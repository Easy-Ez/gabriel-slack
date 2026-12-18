"""Recovery reads: shared read pool, thread-root check, activity-list time limit (spec/behavior.md §10)."""

from __future__ import annotations

import asyncio
import json
import math
import time
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field, replace
from typing import Any

import pytest

from gabriel import ExtraThread
from gabriel.client.apis import batch_message_ids
from gabriel.client.client import GabrielClient, RecoveryOptions
from gabriel.client.recovery import (
    ReadGate,
    WatermarkTracker,
    normalize_max_age,
    normalize_recovery_concurrency,
)
from gabriel.events.types import ConnectionGapEvent, GapRange, GapThread, MessageCreatedEvent
from gabriel.state.store import MemoryStateStore
from gabriel.util.logger import silent_logger
from harness import TEAM, FakeSlack, json_response, make_client, tick, until

WM = "1800000000.000100"
HOUR = 3600.0


class SharedStore(MemoryStateStore):
    persistent = True


def ch(i: int) -> str:
    return f"C0CHAN{i:05d}"


def root(i: int) -> str:
    return f"18000001{i:02d}.000100"


def reply(thread_ts: str, n: int) -> str:
    """Reply ``n`` (≥ 1) of a thread: a little after its root, before the next root."""
    return f"{thread_ts.split('.')[0]}.{100 + n * 100:06d}"


@dataclass
class Chan:
    id: str
    messages: list[str]
    fail: bool = False
    pages: int = 1


@dataclass
class Thread:
    channel: str
    thread_ts: str
    replies: list[str]
    fail: bool = False
    last_active_at: float | None = None  # epoch ms, as stored
    after: str | None = None  # extra threads only


@dataclass
class Scenario:
    channels: list[Chan]
    watched: list[Thread]
    extra: list[Thread] = field(default_factory=list)
    roots: dict[str, str] = field(default_factory=dict)
    roots_fail: bool = False
    delay: Callable[[str, int], float] = lambda _m, _n: 0.01


@dataclass
class Run:
    delivered: list[str]
    gap: ConnectionGapEvent | None
    peak: int
    slack: FakeSlack
    store: SharedStore


Factory = Callable[..., GabrielClient]


@pytest.fixture
async def new_client() -> AsyncIterator[Factory]:
    clients: list[GabrielClient] = []
    fakes: list[FakeSlack] = []

    def factory(slack: FakeSlack, **extra: Any) -> GabrielClient:
        fakes.append(slack)
        client: GabrielClient = make_client(slack, **extra)
        clients.append(client)
        return client

    yield factory
    for c in clients:
        try:
            await c.stop(drain=0.1)
        except Exception:
            pass
    for f in fakes:
        await f.aclose()


async def seed(store: SharedStore, s: Scenario) -> None:
    for c in s.channels:
        await store.set(f"gabriel:wm:{TEAM}:c:{c.id}", WM)
    threads = [
        {
            "channel": t.channel,
            "threadTs": t.thread_ts,
            **({"lastActiveAt": t.last_active_at} if t.last_active_at is not None else {}),
        }
        for t in s.watched
    ]
    await store.set(f"gabriel:threads:{TEAM}", json.dumps(threads))


async def run(
    new_client: Factory, s: Scenario, recovery: RecoveryOptions | None = None, store: SharedStore | None = None
) -> Run:
    """Starts a client on a persisted state: its first connection is a cold resync."""
    store = store or SharedStore()
    slack = FakeSlack()
    state = {"inflight": 0, "peak": 0}

    async def track(method: str, n: int, fn: Callable[[], Any]) -> Any:
        state["inflight"] += 1
        state["peak"] = max(state["peak"], state["inflight"])
        await asyncio.sleep(s.delay(method, n))
        state["inflight"] -= 1
        return fn()

    latest = {c.id: (c.messages[0] if c.messages else WM) for c in s.channels}
    slack.on(
        "client.counts",
        lambda _f, _n: {
            "ok": True,
            "channels": [{"id": i, "latest": v} for i, v in latest.items()],
            "mpims": [],
            "ims": [],
        },
    )

    def history(f: dict[str, str]) -> dict[str, Any]:
        c = next(x for x in s.channels if x.id == f["channel"])
        if c.fail:
            return {"ok": False, "error": "channel_not_found"}
        page = int(f["cursor"]) if f.get("cursor") else 0
        per = math.ceil(len(c.messages) / c.pages)
        chunk = c.messages[page * per : (page + 1) * per]
        more = page + 1 < c.pages
        return {
            "ok": True,
            "has_more": more,
            **({"response_metadata": {"next_cursor": str(page + 1)}} if more else {}),
            "messages": [{"type": "message", "user": "U0BOB000001", "text": "m", "ts": ts} for ts in chunk],
        }

    slack.on("conversations.history", lambda f, n: track("history", n, lambda: history(f)))
    threads = [*s.watched, *s.extra]

    def replies(f: dict[str, str]) -> dict[str, Any]:
        t = next(x for x in threads if x.channel == f["channel"] and x.thread_ts == f["ts"])
        if t.fail:
            return {"ok": False, "error": "channel_not_found"}
        newer = [ts for ts in t.replies if float(ts) > float(f["oldest"])]
        return {
            "ok": True,
            "has_more": False,
            "messages": [
                {"type": "message", "user": "U0BOB000001", "text": "root", "ts": t.thread_ts, "thread_ts": t.thread_ts},
                *(
                    {"type": "message", "user": "U0ALICE0001", "text": "r", "ts": ts, "thread_ts": t.thread_ts}
                    for ts in newer
                ),
            ],
        }

    slack.on("conversations.replies", lambda f, n: track("replies", n, lambda: replies(f)))

    def messages_list(f: dict[str, str]) -> dict[str, Any]:
        if s.roots_fail:
            return {"ok": False, "error": "channel_not_found"}
        data: dict[str, Any] = {}
        for item in json.loads(f["message_ids"]):
            c = item["channel"]
            data[c] = {
                "messages": [
                    {
                        "type": "message",
                        "ts": ts,
                        "thread_ts": ts,
                        "reply_count": 1,
                        "latest_reply": s.roots[f"{c}:{ts}"],
                    }
                    for ts in item["timestamps"]
                    if f"{c}:{ts}" in s.roots
                ]
            }
        return {"ok": True, "messages_data": data}

    slack.on("messages.list", lambda f, n: track("messages.list", n, lambda: messages_list(f)))
    await seed(store, s)
    options = recovery or RecoveryOptions()
    if s.extra:
        extra = [ExtraThread(t.channel, t.thread_ts, t.after or t.thread_ts) for t in s.extra]
        options = replace(options, extra_threads=lambda _ctx: extra)
    client = new_client(slack, state_store=store, recovery=options)
    delivered: list[str] = []
    gaps: list[ConnectionGapEvent] = []
    ready: list[bool] = []

    def on_created(e: MessageCreatedEvent, _ctx: Any) -> None:
        delivered.append(f"{e.channel.id}:{e.ts}")

    client.on("message.created", on_created)
    client.on("connection.gap", lambda e, _ctx: gaps.append(e))
    client.on("connection.ready", lambda _e, _ctx: ready.append(True))
    await client.start()
    await until(lambda: bool(ready), timeout=5.0, label="ready")
    await tick(0.03)
    return Run(delivered, gaps[0] if gaps else None, state["peak"], slack, store)


def by_channel(delivered: list[str]) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    for d in delivered:
        c, ts = d.split(":")
        out.setdefault(c, []).append(ts)
    return dict(sorted(out.items()))


def mixed() -> Scenario:
    channels = [
        Chan(
            ch(i),
            [f"18000009{i}0.000100", f"18000008{i}0.000100", f"18000007{i}0.000100"],
            fail=i == 2,
            pages=3 if i == 4 else 1,
        )
        for i in range(6)
    ]
    watched = [Thread(ch(i), root(i), [reply(root(i), 1), reply(root(i), 2)], fail=i == 3) for i in range(5)]
    extra = [
        # Its newest reply was also broadcast to channel 0: delivered once.
        Thread(ch(0), root(20), [reply(root(20), 1), "1800000900.000100"], after=root(20)),
        Thread(ch(1), root(21), [reply(root(21), 1)], fail=True, after=root(21)),
        Thread(ch(5), root(22), [reply(root(22), 1)], after=root(22)),
    ]
    return Scenario(channels, watched, extra)


def gap_fields(gap: ConnectionGapEvent | None) -> Any:
    assert gap is not None
    return replace(gap, event_id="")


async def test_keeps_at_most_max_concurrent_reads_in_flight(new_client: Factory) -> None:
    r = await run(new_client, mixed(), RecoveryOptions(max_concurrent_reads=5, max_pages_per_channel=2))
    assert r.peak == 5
    assert r.gap is not None


async def test_defaults_to_three_reads_in_flight(new_client: Factory) -> None:
    unset = await run(new_client, mixed(), RecoveryOptions(max_pages_per_channel=2))
    three = await run(new_client, mixed(), RecoveryOptions(max_concurrent_reads=3, max_pages_per_channel=2))
    assert unset.peak == 3
    assert three.peak == 3
    assert by_channel(unset.delivered) == by_channel(three.delivered)
    assert gap_fields(unset.gap) == gap_fields(three.gap)


async def test_same_result_as_a_sequential_recovery(new_client: Factory) -> None:
    # Later requests answer sooner, so completion order is the reverse of request order.
    def delay(_m: str, n: int) -> float:
        return max(0.001, 0.04 - n * 0.003)

    s1, s2 = mixed(), mixed()
    s1.delay = s2.delay = delay
    serial = await run(new_client, s1, RecoveryOptions(max_concurrent_reads=1, max_pages_per_channel=2))
    parallel = await run(new_client, s2, RecoveryOptions(max_concurrent_reads=16, max_pages_per_channel=2))
    assert serial.peak == 1
    assert parallel.peak > 5
    assert by_channel(parallel.delivered) == by_channel(serial.delivered)
    for tss in by_channel(serial.delivered).values():
        assert tss == sorted(tss, key=float)
    assert gap_fields(parallel.gap) == gap_fields(serial.gap)

    gap = serial.gap
    assert gap is not None
    assert serial.delivered.count(f"{ch(0)}:1800000900.000100") == 1
    assert gap.channels_recovered == [ch(0), ch(1), ch(3), ch(4), ch(5)]
    assert gap.threads_recovered == [
        *(GapThread(channel=ch(i), thread_ts=root(i)) for i in (0, 1, 2, 4)),
        GapThread(channel=ch(0), thread_ts=root(20)),
        GapThread(channel=ch(5), thread_ts=root(22)),
    ]
    assert gap.unrecovered == [
        GapRange(channel=ch(2), from_ts=WM, reason="api_error"),
        GapRange(channel=ch(4), from_ts=WM, reason="page_limit"),
        GapRange(channel=ch(3), thread_ts=root(3), from_ts=root(3), reason="api_error"),
        GapRange(channel=ch(1), thread_ts=root(21), from_ts=root(21), reason="api_error"),
    ]
    assert gap.recovered is False
    assert gap.truncated is True
    assert gap.recovered_count == len(serial.delivered)


async def test_reads_one_channels_pages_one_after_another(new_client: Factory) -> None:
    s = Scenario([Chan(ch(0), ["1800000903.000100", "1800000902.000100", "1800000901.000100"], pages=3)], [])
    r = await run(new_client, s, RecoveryOptions(max_concurrent_reads=8))
    assert r.peak == 1
    assert [c.fields.get("cursor") for c in r.slack.calls_to("conversations.history")] == [None, "1", "2"]
    assert len(r.delivered) == 3


async def test_waits_out_a_shared_429_and_continues(new_client: Factory) -> None:
    store = SharedStore()
    watched = [Thread(ch(i), root(i), [reply(root(i), 1)]) for i in range(6)]
    await seed(store, Scenario([], watched))
    slack = FakeSlack()
    limited: list[float] = []
    served: list[float] = []

    async def handler(f: dict[str, str], n: int) -> Any:
        await asyncio.sleep(0.01)
        if n <= 3:
            limited.append(time.monotonic())
            return json_response({"ok": False, "error": "ratelimited"}, 429, {"retry-after": "1"})
        served.append(time.monotonic())
        t = next(x for x in watched if x.thread_ts == f["ts"])
        return {
            "ok": True,
            "has_more": False,
            "messages": [
                {"type": "message", "user": "U0ALICE0001", "text": "r", "ts": ts, "thread_ts": t.thread_ts}
                for ts in t.replies
            ],
        }

    slack.on("conversations.replies", handler)
    client = new_client(slack, state_store=store, recovery=RecoveryOptions(max_concurrent_reads=3))
    gaps: list[ConnectionGapEvent] = []
    ready: list[bool] = []
    client.on("connection.gap", lambda e, _ctx: gaps.append(e))
    client.on("connection.ready", lambda _e, _ctx: ready.append(True))
    await client.start()
    await until(lambda: bool(ready), timeout=5.0, label="ready")
    assert len(limited) == 3
    # Nothing was sent again before the cool-down ended, not even the threads still queued.
    assert min(served) >= max(limited) + 0.9
    assert len(served) == 6
    assert gaps[0].recovered is True
    assert gaps[0].recovered_count == 6
    assert gaps[0].unrecovered == []


async def test_reports_rate_limited_only_once_retries_are_used_up(new_client: Factory) -> None:
    store = SharedStore()
    watched = [Thread(ch(i), root(i), [reply(root(i), 1)]) for i in range(2)]
    await seed(store, Scenario([], watched))
    slack = FakeSlack()
    slack.on(
        "conversations.replies",
        lambda f, _n: (
            json_response({"ok": False, "error": "ratelimited"}, 429, {"retry-after": "1"})
            if f["ts"] == root(0)
            else {
                "ok": True,
                "has_more": False,
                "messages": [
                    {
                        "type": "message",
                        "user": "U0ALICE0001",
                        "text": "r",
                        "ts": reply(root(1), 1),
                        "thread_ts": root(1),
                    }
                ],
            }
        ),
    )
    client = new_client(slack, state_store=store, recovery=RecoveryOptions(max_concurrent_reads=2))
    gaps: list[ConnectionGapEvent] = []
    client.on("connection.gap", lambda e, _ctx: gaps.append(e))
    await client.start()
    await until(lambda: bool(gaps), timeout=10.0, label="gap")
    # 1 attempt + 3 retries for the limited thread.
    assert len([c for c in slack.calls_to("conversations.replies") if c.fields["ts"] == root(0)]) == 4
    assert gaps[0].unrecovered == [GapRange(channel=ch(0), thread_ts=root(0), from_ts=root(0), reason="rate_limited")]
    assert gaps[0].threads_recovered == [GapThread(channel=ch(1), thread_ts=root(1))]


async def test_skips_threads_whose_root_shows_nothing_newer(new_client: Factory) -> None:
    s = Scenario(
        [],
        [
            Thread(ch(0), root(0), []),  # latest_reply == the thread's watermark: skipped
            Thread(ch(1), root(1), [reply(root(1), 1)]),  # newer reply: read
            Thread(ch(2), root(2), [reply(root(2), 1)]),  # root not returned: read
        ],
        [
            Thread(ch(3), root(3), [reply(root(3), 1), reply(root(3), 2)], after=reply(root(3), 2)),  # skipped
            Thread(ch(4), root(4), [reply(root(4), 1)], after=root(4)),  # read
        ],
        roots={
            f"{ch(0)}:{root(0)}": root(0),
            f"{ch(1)}:{root(1)}": reply(root(1), 1),
            f"{ch(3)}:{root(3)}": reply(root(3), 2),
            f"{ch(4)}:{root(4)}": reply(root(4), 1),
        },
    )
    r = await run(new_client, s)
    assert len(r.slack.calls_to("messages.list")) == 1
    assert sorted(c.fields["ts"] for c in r.slack.calls_to("conversations.replies")) == [root(1), root(2), root(4)]
    assert sorted(r.delivered) == [
        f"{ch(1)}:{reply(root(1), 1)}",
        f"{ch(2)}:{reply(root(2), 1)}",
        f"{ch(4)}:{reply(root(4), 1)}",
    ]
    assert r.gap is not None
    assert r.gap.recovered is True
    assert r.gap.unrecovered == []


async def test_reads_every_thread_when_messages_list_fails(new_client: Factory) -> None:
    s = Scenario(
        [],
        [Thread(ch(i), root(i), [reply(root(i), 1)]) for i in range(2)],
        roots={f"{ch(0)}:{root(0)}": root(0)},
        roots_fail=True,
    )
    r = await run(new_client, s)
    assert len(r.slack.calls_to("conversations.replies")) == 2
    assert len(r.delivered) == 2
    assert r.gap is not None
    assert r.gap.recovered is True


def test_batches_roots_by_50_messages_and_20_channels() -> None:
    wanted = {ch(i): [root(1), root(2), root(3)] for i in range(25)}
    batches = batch_message_ids(wanted)
    for b in batches:
        assert len(b) <= 20
        assert sum(len(v) for v in b.values()) <= 50
    assert sum(len(v) for b in batches for v in b.values()) == 75


def test_max_concurrent_reads_values() -> None:
    assert normalize_recovery_concurrency(None) == 3
    assert normalize_recovery_concurrency(float("nan")) == 3
    assert normalize_recovery_concurrency("8") == 3
    assert normalize_recovery_concurrency(True) == 3
    assert normalize_recovery_concurrency(0) == 1
    assert normalize_recovery_concurrency(-4) == 1
    assert normalize_recovery_concurrency(2.9) == 2
    assert normalize_recovery_concurrency(100) == 16
    assert normalize_recovery_concurrency(float("inf")) == 16


async def test_read_gate_starts_in_call_order() -> None:
    gate = ReadGate(1)
    order: list[int] = []

    async def job(i: int) -> None:
        order.append(i)

    await asyncio.gather(*(gate.run(lambda i=i: job(i)) for i in range(4)))
    assert order == [0, 1, 2, 3]


# ---------------------------------------------------------------------------------------------
# watched_threads_max_age

C = "C0GENERAL01"
T1 = "1800000001.000100"
T2 = "1800000002.000100"


def tracker(store: MemoryStateStore, now: list[float], max_age: float | None = None) -> WatermarkTracker:
    return WatermarkTracker(
        store, lambda: TEAM, 100, silent_logger, 500, watched_threads_max_age=max_age, now=lambda: now[0]
    )


async def test_drops_threads_idle_for_longer_than_the_limit() -> None:
    store = MemoryStateStore()
    start = 1_800_000_100.0
    now = [start]
    marks = tracker(store, now, 24 * HOUR)
    marks.watch_thread(C, T1)
    now[0] += 20 * HOUR
    marks.watch_thread(C, T2)
    # A reply older than the thread's last activity (e.g. recovered) does not refresh it.
    marks.begin(C, "1800000003.000100", T1, True)
    marks.complete(C, "1800000003.000100", T1, True)
    await marks.flush()
    assert await store.get(f"gabriel:wm:{TEAM}:t:{C}:{T1}") == "1800000003.000100"
    now[0] += 5 * HOUR
    assert [t.thread_ts for t in marks.thread_watermarks()] == [T2]
    assert not marks.is_thread_watched(C, T1)
    await marks.flush()
    assert await store.get(f"gabriel:wm:{TEAM}:t:{C}:{T1}") is None
    stored = json.loads(await store.get(f"gabriel:threads:{TEAM}") or "[]")
    assert stored == [{"channel": C, "threadTs": T2, "lastActiveAt": int((start + 20 * HOUR) * 1000)}]


def test_a_received_reply_counts_as_activity() -> None:
    now = [1_800_000_000.0]
    marks = tracker(MemoryStateStore(), now, 24 * HOUR)
    marks.watch_thread(C, T1)
    now[0] += 23 * HOUR
    marks.begin(C, f"{int(now[0])}.000100", T1)
    now[0] += 23 * HOUR
    assert [t.thread_ts for t in marks.thread_watermarks()] == [T1]
    now[0] += 2 * HOUR
    assert marks.thread_watermarks() == []


def test_keeps_the_watermark_of_an_idle_thread_written_in_again() -> None:
    now = [1_800_000_100.0]
    marks = tracker(MemoryStateStore(), now, HOUR)
    marks.watch_thread(C, T1)
    marks.begin(C, "1800000003.000100", T1, True)
    marks.complete(C, "1800000003.000100", T1, True)
    now[0] += 2 * HOUR
    marks.watch_thread(C, T1)
    assert [(t.thread_ts, t.wm) for t in marks.thread_watermarks()] == [(T1, "1800000003.000100")]


def test_explicit_watches_never_expire() -> None:
    now = [1_000 * HOUR]
    marks = tracker(MemoryStateStore(), now, HOUR)
    marks.watch_thread(C, T1)
    marks.watch_explicit(C, T1)
    now[0] += 10 * HOUR
    assert [t.thread_ts for t in marks.thread_watermarks()] == [T1]


async def test_reads_a_list_stored_without_times_as_active_when_loaded() -> None:
    store = MemoryStateStore()
    await store.set(
        f"gabriel:threads:{TEAM}",
        json.dumps([{"channel": C, "threadTs": T1}, {"channel": C, "threadTs": T2, "lastActiveAt": 900 * HOUR * 1000}]),
    )
    now = [1_000 * HOUR]
    marks = tracker(store, now, 24 * HOUR)
    await marks.load()
    assert [t.thread_ts for t in marks.thread_watermarks()] == [T1]
    now[0] += 25 * HOUR
    assert marks.thread_watermarks() == []


async def test_changes_nothing_without_the_option() -> None:
    store = MemoryStateStore()
    await store.set(f"gabriel:threads:{TEAM}", json.dumps([{"channel": C, "threadTs": T1, "lastActiveAt": 1}]))
    now = [1_000 * HOUR]
    marks = tracker(store, now)
    await marks.load()
    marks.watch_thread(C, T2)
    now[0] += 10_000 * HOUR
    assert [t.thread_ts for t in marks.thread_watermarks()] == [T1, T2]
    assert normalize_max_age(None) is None
    assert normalize_max_age(0) is None
    assert normalize_max_age(-1) is None
    assert normalize_max_age(float("inf")) is None
    assert normalize_max_age(HOUR) == HOUR


async def test_expired_thread_is_not_read_but_can_be_an_extra_thread(new_client: Factory) -> None:
    old = (time.time() - 48 * HOUR) * 1000
    s = Scenario(
        [],
        [
            Thread(ch(0), root(0), [reply(root(0), 1)], last_active_at=old),
            Thread(ch(1), root(1), [reply(root(1), 1)]),
        ],
    )
    options = RecoveryOptions(watched_threads_max_age=24 * HOUR)
    r = await run(new_client, s, options)
    assert [c.fields["ts"] for c in r.slack.calls_to("conversations.replies")] == [root(1)]
    assert r.delivered == [f"{ch(1)}:{reply(root(1), 1)}"]
    await tick(1.1)  # flush
    assert root(0) not in (await r.store.get(f"gabriel:threads:{TEAM}") or "")

    again = Scenario([], s.watched, [Thread(ch(0), root(0), [reply(root(0), 1)], after=root(0))])
    r2 = await run(new_client, again, options)
    assert sorted(c.fields["ts"] for c in r2.slack.calls_to("conversations.replies")) == [root(0), root(1)]
