"""recovery.extra_threads: threads read once during a blocking recovery (spec/behavior.md §10.3)."""

from __future__ import annotations

import asyncio
import re
from collections.abc import AsyncIterator, Callable
from typing import Any

import pytest

from gabriel import ExtraThread, ExtraThreadsContext
from gabriel.client.client import GabrielClient, RecoveryOptions
from gabriel.events.types import ConnectionGapEvent, ConnectionReadyEvent, GapRange, GapThread, MessageCreatedEvent
from gabriel.state.store import MemoryStateStore
from harness import TEAM, FakeSlack, make_client, message_frame, tick, until

CH = "C0GENERAL01"
OLD = "1800000100.000100"  # an old thread this client never took part in
OLD2 = "1800000200.000100"
OLD3 = "1800000300.000100"

#: Every Web API method name that writes, marks or subscribes.
WRITE_METHOD = re.compile(
    r"^(chat\.|subscriptions\.|reactions\.|files\.|conversations\.(mark|join|leave|open|close)|.*\.mark$)"
)


class SharedStore(MemoryStateStore):
    persistent = True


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


def fake_slack() -> FakeSlack:
    """A fake Slack whose channel history is empty unless a test serves it."""
    return FakeSlack().on("conversations.history", lambda _f, _n: {"ok": True, "has_more": False, "messages": []})


def serve_threads(
    slack: FakeSlack,
    threads: dict[str, list[str]],
    fail: frozenset[str] = frozenset(),
    deleted: frozenset[str] = frozenset(),
) -> None:
    """Threads whose replies honour ``oldest`` / ``inclusive=false``; ``fail`` answers an error.

    The error is not retryable, so a failure is reported at once: a transient one (``internal_error``)
    would be retried with jittered backoff for up to ~3.5 s, longer than ``until()`` waits.
    ``deleted`` threads are gone as a whole (root and every reply): Slack answers ``thread_not_found``.
    """

    def handler(f: dict[str, str], _n: int) -> dict[str, Any]:
        root = f.get("ts", "")
        if root in fail:
            return {"ok": False, "error": "channel_not_found"}
        if root in deleted:
            return {"ok": False, "error": "thread_not_found"}
        oldest = f.get("oldest")
        newer = [ts for ts in threads.get(root, []) if not oldest or float(ts) > float(oldest)]
        return {
            "ok": True,
            "has_more": False,
            "messages": [
                {"type": "message", "user": "U0BOB000001", "text": "root", "ts": root, "thread_ts": root},
                *(
                    {"type": "message", "user": "U0ALICE0001", "text": f"reply {ts}", "ts": ts, "thread_ts": root}
                    for ts in newer
                ),
            ],
        }

    slack.on("conversations.replies", handler)


async def cold_reconnect(client: GabrielClient, slack: FakeSlack) -> None:
    sockets = len(slack.sockets)
    client.core.ws.mark_ready(False)
    slack.socket.server_close(1006)  # no fast-reconnect ticket → cold reconnect
    await until(lambda: len(slack.sockets) == sockets + 1, timeout=5.0, label="reconnect")


class Seen:
    def __init__(self) -> None:
        self.created: list[MessageCreatedEvent] = []
        self.log: list[str] = []
        self.gaps: list[ConnectionGapEvent] = []

    def attach(self, client: GabrielClient) -> None:
        def on_created(e: MessageCreatedEvent, _ctx: Any) -> None:
            self.created.append(e)
            self.log.append(f"{e.delivery}:{e.ts}")

        def on_gap(e: ConnectionGapEvent, _ctx: Any) -> None:
            self.gaps.append(e)
            self.log.append("gap")

        client.on("message.created", on_created)
        client.on("connection.gap", on_gap)
        client.on("connection.ready", lambda _e, _ctx: self.log.append("ready"))

    def reset(self) -> None:
        self.created.clear()
        self.log.clear()
        self.gaps.clear()


async def with_watermark(new_client: Factory, slack: FakeSlack, **extra: Any) -> tuple[GabrielClient, Seen]:
    """A started client that has seen one realtime message, so the channel has a watermark."""
    client = new_client(slack, **extra)
    seen = Seen()
    seen.attach(client)
    await client.start()
    slack.socket.deliver(message_frame(ts="1800000001.000100"))
    await until(lambda: len(seen.created) == 1)
    await tick(0.02)
    seen.reset()
    return client, seen


async def test_cold_start_delivers_extra_threads_in_order_before_ready(new_client: Factory) -> None:
    store = SharedStore()
    slack1 = fake_slack()
    first = new_client(slack1, state_store=store)
    first_seen = Seen()
    first_seen.attach(first)
    await first.start()
    slack1.socket.deliver(message_frame(ts="1800000001.000100"))
    await until(lambda: len(first_seen.created) == 1)
    await first.stop(drain=0.1)

    slack = fake_slack()
    slack.on(
        "client.counts",
        lambda _f, _n: {"ok": True, "channels": [{"id": CH, "latest": "1800000400.000100"}], "mpims": [], "ims": []},
    )
    slack.on(
        "conversations.history",
        lambda _f, _n: {
            "ok": True,
            "has_more": False,
            "messages": [
                {"type": "message", "user": "U0BOB000001", "text": "missed 2", "ts": "1800000400.000100"},
                {"type": "message", "user": "U0BOB000001", "text": "missed 1", "ts": "1800000150.000100"},
            ],
        },
    )
    serve_threads(slack, {OLD: ["1800000101.000100", "1800000120.000100", "1800000450.000100"]})
    calls: list[ExtraThreadsContext] = []

    def extra_threads(ctx: ExtraThreadsContext) -> list[ExtraThread]:
        calls.append(ctx)
        return [ExtraThread(channel=CH, thread_ts=OLD, after="1800000101.000100")]

    client = new_client(slack, state_store=store, recovery=RecoveryOptions(extra_threads=extra_threads))
    seen = Seen()
    seen.attach(client)
    await client.start()
    # Recovered as part of the gap, which is emitted before ready on the same lane.
    assert len(slack.calls_to("conversations.replies")) == 1
    await until(lambda: "ready" in seen.log and len(seen.created) == 4)

    assert calls == [ExtraThreadsContext(cause="cold_resync")]
    assert [x for x in seen.log if x in ("gap", "ready")] == ["gap", "ready"]
    assert [x for x in seen.log if x not in ("gap", "ready")] == [
        "backfill:1800000120.000100",
        "backfill:1800000150.000100",
        "backfill:1800000400.000100",
        "backfill:1800000450.000100",
    ]
    fields = slack.calls_to("conversations.replies")[0].fields
    assert (fields["channel"], fields["ts"], fields["oldest"], fields["inclusive"]) == (
        CH,
        OLD,
        "1800000101.000100",
        "false",
    )
    gap = seen.gaps[0]
    assert (gap.cause, gap.recovered, gap.recovered_count, gap.truncated) == ("cold_resync", True, 4, False)
    assert gap.channels_recovered == [CH]
    assert gap.threads_recovered == [GapThread(channel=CH, thread_ts=OLD)]
    assert gap.unrecovered == []

    # One-shot and read-only: no watch, no stored thread watermark, no write request.
    assert client.threads.watched() == []
    await client.stop(drain=0.1)
    assert [k for k in await store.keys("gabriel:wm:") if OLD in k] == []
    assert OLD not in (await store.get(f"gabriel:threads:{TEAM}") or "")
    assert [c for c in slack.calls if WRITE_METHOD.match(c.method)] == []
    # The channel watermark comes from channel history alone, not from the newer extra reply.
    assert await store.get(f"gabriel:wm:{TEAM}:c:{CH}") == "1800000400.000100"


async def test_not_called_on_fast_reconnect(new_client: Factory) -> None:
    slack = fake_slack()
    slack.hello_fast = lambda n: n > 1
    serve_threads(slack, {OLD: ["1800000101.000100"]})
    called = 0

    def extra_threads(_ctx: ExtraThreadsContext) -> list[ExtraThread]:
        nonlocal called
        called += 1
        return [ExtraThread(channel=CH, thread_ts=OLD, after=OLD)]

    _, seen = await with_watermark(new_client, slack, recovery=RecoveryOptions(extra_threads=extra_threads))
    sockets = len(slack.sockets)
    slack.socket.server_close(1006)
    await until(lambda: len(slack.sockets) == sockets + 1, timeout=5.0)
    await tick(2.3)  # the reconcile after a fast reconnect runs after 2 s
    assert called == 0
    assert slack.calls_to("conversations.replies") == []
    assert seen.created == []


async def test_skips_threads_already_watched(new_client: Factory) -> None:
    slack = fake_slack()
    serve_threads(slack, {OLD: ["1800000101.000100"], OLD2: ["1800000201.000100"]})
    client, seen = await with_watermark(
        new_client,
        slack,
        recovery=RecoveryOptions(
            extra_threads=lambda _ctx: [
                ExtraThread(channel=CH, thread_ts=OLD, after=OLD),
                {"channel": CH, "thread_ts": OLD2, "after": OLD2},  # mappings work too
            ]
        ),
    )
    await client.threads.watch(CH, OLD)
    await until(lambda: len(seen.created) == 1)
    before = len(slack.calls_to("conversations.replies"))
    await cold_reconnect(client, slack)
    await until(lambda: len(seen.gaps) == 1)
    fetched = sorted(c.fields["ts"] for c in slack.calls_to("conversations.replies")[before:])
    assert fetched == [OLD, OLD2]  # OLD once (as a watched thread), OLD2 once (extra)
    assert [e.ts for e in seen.created] == ["1800000101.000100", "1800000201.000100"]


def _raises(_ctx: ExtraThreadsContext) -> list[ExtraThread]:
    raise RuntimeError("boom")


async def _rejects(_ctx: ExtraThreadsContext) -> list[ExtraThread]:
    raise RuntimeError("boom")


async def _hangs(_ctx: ExtraThreadsContext) -> list[ExtraThread]:
    await asyncio.Event().wait()
    return []


@pytest.mark.parametrize("extra_threads", [_raises, _rejects, _hangs])
async def test_recovers_as_usual_when_the_callback_fails(new_client: Factory, extra_threads: Any) -> None:
    slack = fake_slack()
    slack.on(
        "client.counts",
        lambda _f, _n: {"ok": True, "channels": [{"id": CH, "latest": "1800000002.000100"}], "mpims": [], "ims": []},
    )
    slack.on(
        "conversations.history",
        lambda _f, _n: {
            "ok": True,
            "has_more": False,
            "messages": [{"type": "message", "user": "U0BOB000001", "text": "missed", "ts": "1800000002.000100"}],
        },
    )
    client, seen = await with_watermark(
        new_client, slack, recovery=RecoveryOptions(extra_threads=extra_threads, extra_threads_timeout=0.1)
    )
    await cold_reconnect(client, slack)
    await until(lambda: "ready" in seen.log and "backfill:1800000002.000100" in seen.log)
    assert [x for x in seen.log if x != "backfill:1800000002.000100"] == ["gap", "ready"]
    gap = seen.gaps[0]
    assert (gap.recovered, gap.recovered_count, gap.truncated, gap.threads_recovered) == (True, 1, False, [])
    assert client.health().status == "healthy"
    assert slack.calls_to("conversations.replies") == []


async def test_failed_thread_goes_to_unrecovered_without_affecting_others(new_client: Factory) -> None:
    slack = fake_slack()
    serve_threads(slack, {OLD: ["1800000101.000100"], OLD3: ["1800000301.000100"]}, fail=frozenset({OLD2}))

    async def extra_threads(_ctx: ExtraThreadsContext) -> list[ExtraThread]:
        return [
            ExtraThread(channel=CH, thread_ts=OLD, after=OLD),
            ExtraThread(channel=CH, thread_ts=OLD2, after="1800000250.000100"),
            ExtraThread(channel=CH, thread_ts=OLD3, after=OLD3),
        ]

    client, seen = await with_watermark(new_client, slack, recovery=RecoveryOptions(extra_threads=extra_threads))
    await cold_reconnect(client, slack)
    await until(lambda: len(seen.gaps) == 1 and len(seen.created) == 2)
    assert [(e.ts, e.delivery, e.thread.root_ts if e.thread else None) for e in seen.created] == [
        ("1800000101.000100", "backfill", OLD),
        ("1800000301.000100", "backfill", OLD3),
    ]
    gap = seen.gaps[0]
    assert (gap.recovered, gap.recovered_count) == (False, 2)
    assert gap.threads_recovered == [GapThread(channel=CH, thread_ts=OLD), GapThread(channel=CH, thread_ts=OLD3)]
    assert gap.unrecovered == [GapRange(channel=CH, thread_ts=OLD2, from_ts="1800000250.000100", reason="api_error")]


async def test_thread_deleted_as_a_whole_is_not_unrecovered(new_client: Factory) -> None:
    slack = fake_slack()
    serve_threads(slack, {OLD2: ["1800000201.000100"]}, deleted=frozenset({OLD}))
    threads = [ExtraThread(channel=CH, thread_ts=ts, after=ts) for ts in (OLD, OLD2)]
    client, seen = await with_watermark(
        new_client, slack, recovery=RecoveryOptions(extra_threads=lambda _ctx: list(threads))
    )
    ready: list[ConnectionReadyEvent] = []
    client.on(ConnectionReadyEvent, lambda e, _ctx: ready.append(e))
    await cold_reconnect(client, slack)
    await until(lambda: len(ready) == 1 and len(seen.created) == 1)
    assert [c.fields["ts"] for c in slack.calls_to("conversations.replies")] == [OLD, OLD2]
    assert [(e.ts, e.delivery) for e in seen.created] == [("1800000201.000100", "backfill")]
    assert len(seen.gaps) == 1
    gap = seen.gaps[0]
    assert (gap.recovered, gap.recovered_count, gap.truncated, gap.unrecovered) == (True, 1, False, [])
    assert gap.threads_recovered == [GapThread(channel=CH, thread_ts=OLD2)]
    assert ready[0].degraded is False


async def test_replies_read_before_the_thread_was_deleted_are_delivered(new_client: Factory) -> None:
    slack = fake_slack()

    def handler(f: dict[str, str], _n: int) -> dict[str, Any]:
        if f.get("cursor"):
            return {"ok": False, "error": "thread_not_found"}
        reply = {"type": "message", "user": "U0ALICE0001", "text": "reply", "ts": "1800000101.000100", "thread_ts": OLD}
        return {"ok": True, "has_more": True, "response_metadata": {"next_cursor": "page2"}, "messages": [reply]}

    slack.on("conversations.replies", handler)
    client, seen = await with_watermark(
        new_client,
        slack,
        recovery=RecoveryOptions(extra_threads=lambda _ctx: [ExtraThread(channel=CH, thread_ts=OLD, after=OLD)]),
    )
    ready: list[ConnectionReadyEvent] = []
    client.on(ConnectionReadyEvent, lambda e, _ctx: ready.append(e))
    await cold_reconnect(client, slack)
    await until(lambda: len(ready) == 1 and len(seen.created) == 1)
    assert len(slack.calls_to("conversations.replies")) == 2
    assert [e.ts for e in seen.created] == ["1800000101.000100"]
    gap = seen.gaps[0]
    assert (gap.recovered, gap.recovered_count, gap.unrecovered) == (True, 1, [])
    assert gap.threads_recovered == [GapThread(channel=CH, thread_ts=OLD)]
    assert ready[0].degraded is False


async def test_drops_invalid_entries_and_truncates(new_client: Factory) -> None:
    slack = fake_slack()
    serve_threads(slack, {OLD: ["1800000101.000100"], OLD2: ["1800000201.000100"], OLD3: ["1800000301.000100"]})
    entries: list[Any] = [
        {"channel": "general", "thread_ts": OLD, "after": OLD},  # not a channel ID
        {"channel": CH, "thread_ts": "yesterday", "after": OLD},  # not a timestamp
        {"channel": CH, "thread_ts": OLD, "after": 1800000100},  # not a string
        None,
        ExtraThread(channel=CH, thread_ts=OLD, after=OLD),
        ExtraThread(channel=CH, thread_ts=OLD, after=OLD),  # duplicate
        ExtraThread(channel=CH, thread_ts=OLD2, after=OLD2),
        ExtraThread(channel=CH, thread_ts=OLD3, after=OLD3),  # over the limit
    ]
    client, seen = await with_watermark(
        new_client, slack, recovery=RecoveryOptions(max_extra_threads=2, extra_threads=lambda _ctx: entries)
    )
    await cold_reconnect(client, slack)
    await until(lambda: len(seen.gaps) == 1 and len(seen.created) == 2)
    await tick(0.02)
    assert [c.fields["ts"] for c in slack.calls_to("conversations.replies")] == [OLD, OLD2]
    assert [e.ts for e in seen.created] == ["1800000101.000100", "1800000201.000100"]
    gap = seen.gaps[0]
    assert (gap.truncated, gap.recovered, gap.recovered_count, gap.unrecovered) == (True, True, 2, [])


async def test_fetches_at_most_three_threads_at_once(new_client: Factory) -> None:
    slack = fake_slack()
    inflight = 0
    peak = 0

    async def replies(_f: dict[str, str], _n: int) -> dict[str, Any]:
        nonlocal inflight, peak
        inflight += 1
        peak = max(peak, inflight)
        await asyncio.sleep(0.02)
        inflight -= 1
        return {"ok": True, "has_more": False, "messages": []}

    slack.on("conversations.replies", replies)
    roots = [f"18000005{i}0.000100" for i in range(7)]
    client, seen = await with_watermark(
        new_client,
        slack,
        recovery=RecoveryOptions(extra_threads=lambda _ctx: [ExtraThread(CH, r, r) for r in roots]),
    )
    await cold_reconnect(client, slack)
    await until(lambda: "ready" in seen.log)
    assert len(slack.calls_to("conversations.replies")) == 7
    assert peak == 3


async def test_reply_also_seen_in_realtime_is_delivered_once(new_client: Factory) -> None:
    slack = fake_slack()
    gate = asyncio.Event()

    async def replies(f: dict[str, str], _n: int) -> dict[str, Any]:
        await gate.wait()
        msgs = [
            {"type": "message", "user": "U0BOB000001", "text": "root", "ts": OLD, "thread_ts": OLD},
            {"type": "message", "user": "U0ALICE0001", "text": "reply", "ts": "1800000101.000100", "thread_ts": OLD},
            {"type": "message", "user": "U0ALICE0001", "text": "reply", "ts": "1800000102.000100", "thread_ts": OLD},
        ]
        return {"ok": True, "has_more": False, "messages": [m for m in msgs if float(m["ts"]) > float(f["oldest"])]}

    slack.on("conversations.replies", replies)
    client, seen = await with_watermark(
        new_client, slack, recovery=RecoveryOptions(extra_threads=lambda _ctx: [ExtraThread(CH, OLD, OLD)])
    )
    await cold_reconnect(client, slack)
    await until(lambda: len(slack.calls_to("conversations.replies")) == 1)
    # Arrives in realtime while the thread is being read: buffered, then de-duplicated.
    slack.socket.deliver(message_frame(ts="1800000102.000100", event_ts="1800000102.000100", thread_ts=OLD))
    await tick(0.02)
    gate.set()
    await until(lambda: "ready" in seen.log)
    await tick(0.05)
    assert [e.ts for e in seen.created] == ["1800000101.000100", "1800000102.000100"]

    # Delivered in realtime after the recovery: still once.
    slack.socket.deliver(message_frame(ts="1800000101.000100", event_ts="1800000101.000100", thread_ts=OLD))
    await tick(0.05)
    assert len(seen.created) == 2
