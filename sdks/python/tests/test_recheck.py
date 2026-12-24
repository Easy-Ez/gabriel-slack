"""Edits and deletions made while disconnected (spec §10.4), ephemeral messages (§6.6), sleep-aware clock (§5.2)."""

from __future__ import annotations

import asyncio
import json
import math
import time
from collections.abc import AsyncIterator, Callable
from typing import Any

import pytest

from gabriel import GabrielError
from gabriel.client.client import ConcurrencyOptions, GabrielClient, RecoveryOptions
from gabriel.client.recheck import normalize_recent_limit
from gabriel.core.ws import WsTimings
from gabriel.state.store import MemoryStateStore
from gabriel.util import clock
from harness import TEAM, FakeSlack, make_client, message_frame, tick, until

CH = "C0GENERAL01"
A = "1800000001.000100"
B = "1800000002.000100"
C = "1800000003.000100"
EDIT = "1800000050.000000"
EDITED = {"text": "fixed", "edited": {"user": "U0ALICE0001", "ts": EDIT}}

Factory = Callable[..., GabrielClient]


class SharedStore(MemoryStateStore):
    persistent = True


class Stored:
    """Server side of ``messages.list``: stored messages, their versions, and readability."""

    def __init__(self, *tss: str) -> None:
        self.messages: dict[str, tuple[dict[str, Any], str]] = {}
        self.hidden = False
        self.fail = False
        for ts in tss:
            self.put(ts)

    def put(self, ts: str, version: str | None = None, **over: Any) -> None:
        body = {"type": "message", "user": "U0ALICE0001", "text": "hello", "ts": ts, **over}
        self.messages[ts] = (body, version or ts)

    def serve(self, slack: FakeSlack) -> None:
        slack.on("conversations.history", lambda _f, _n: {"ok": True, "messages": [], "has_more": False})
        slack.on("messages.list", self._list)

    def _list(self, f: dict[str, str], _n: int) -> dict[str, Any]:
        if self.fail:
            return {"ok": False, "error": "internal_error"}
        cached = json.loads(f["cached_latest_updates"])
        if any(not isinstance(v, str) for v in cached.values()):
            return {"ok": False, "error": "invalid_arguments"}
        data: dict[str, Any] = {}
        for entry in json.loads(f["message_ids"]):
            if self.hidden:
                continue
            known = [ts for ts in entry["timestamps"] if ts in self.messages]
            changed = [ts for ts in known if cached.get(ts) != self.messages[ts][1]]
            data[entry["channel"]] = {
                "messages": [self.messages[ts][0] for ts in changed],
                "latest_updates": {ts: self.messages[ts][1] for ts in changed},
                "unchanged_messages": [ts for ts in known if ts not in changed],
            }
        return {"ok": True, "messages_data": data}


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


class Events:
    def __init__(self, client: GabrielClient) -> None:
        self.all: list[Any] = []

        async def record(evt: Any, _ctx: Any = None) -> None:
            self.all.append(evt)

        for t in ("message.created", "message.updated", "message.deleted", "connection.gap"):
            client.on(t, record)  # type: ignore[call-overload]

    def of(self, type: str) -> list[Any]:
        return [e for e in self.all if e.type == type]


async def started(new_client: Factory, slack: FakeSlack, **extra: Any) -> tuple[GabrielClient, Events]:
    client = new_client(slack, **extra)
    events = Events(client)
    await client.start()
    return client, events


async def cold_reconnect(client: GabrielClient, slack: FakeSlack) -> None:
    n = len(slack.sockets)
    await until(lambda: client.core.ws.state == "READY")
    slack.socket.server_close(1006)
    await until(lambda: len(slack.sockets) == n + 1 and client.core.ws.state == "READY", 5.0, "reconnect")
    await tick(0.03)


def deliver(slack: FakeSlack, *tss: str) -> None:
    for ts in tss:
        slack.socket.deliver(message_frame(ts=ts, event_ts=ts))


def cached(slack: FakeSlack, call: int) -> Any:
    return json.loads(slack.calls_to("messages.list")[call].fields["cached_latest_updates"])


async def test_delivers_offline_edits_and_deletions_once(new_client: Factory) -> None:
    slack = FakeSlack()
    stored = Stored(A, B, C)
    stored.serve(slack)
    client, events = await started(new_client, slack)
    deliver(slack, A, B, C)
    await until(lambda: len(events.of("message.created")) == 3)

    stored.put(A, "v2", **EDITED)
    del stored.messages[B]
    stored.put(C, "v2", reactions=[{"name": "eyes", "users": ["U0BOB000001"], "count": 1}])
    await cold_reconnect(client, slack)

    [updated] = events.of("message.updated")
    assert (updated.ts, updated.current_markdown, updated.edited_at) == (A, "fixed", EDIT)
    assert (updated.delivery, updated.previous_markdown) == ("backfill", None)
    [deleted] = events.of("message.deleted")
    assert (deleted.deleted_ts, deleted.delivery) == (B, "backfill")
    [gap] = events.of("connection.gap")
    assert (gap.cause, gap.recovered, gap.recovered_count, gap.updates_recovered) == ("cold_resync", True, 0, 2)
    assert cached(slack, 0) == {A: A, B: B, C: C}

    await cold_reconnect(client, slack)
    assert cached(slack, 1) == {A: "v2", C: "v2"}
    assert [len(events.of(t)) for t in ("message.updated", "message.deleted", "connection.gap")] == [1, 1, 1]


async def test_does_not_repeat_what_realtime_delivered(new_client: Factory) -> None:
    slack = FakeSlack()
    stored = Stored()
    stored.put(A, "v2", **EDITED)
    stored.serve(slack)
    client, events = await started(new_client, slack)
    deliver(slack, A, B)
    await until(lambda: len(events.of("message.created")) == 2)
    at = "1800000050.000200"
    slack.socket.deliver(
        {
            "type": "message",
            "subtype": "message_changed",
            "channel": CH,
            "ts": at,
            "event_ts": at,
            "message": stored.messages[A][0],
            "previous_message": {"text": "hello", "ts": A},
        }
    )
    slack.socket.deliver(
        {"type": "message", "subtype": "message_deleted", "channel": CH, "deleted_ts": B, "ts": "1800000051.000200"}
    )
    await until(lambda: len(events.of("message.updated")) == 1 and len(events.of("message.deleted")) == 1)
    assert events.of("message.updated")[0].delivery is None
    await cold_reconnect(client, slack)
    assert (len(events.of("message.updated")), len(events.of("message.deleted"))) == (1, 1)


async def test_delivers_a_dropped_realtime_edit_or_deletion_again(new_client: Factory) -> None:
    slack = FakeSlack()
    stored = Stored()
    stored.serve(slack)
    client, events = await started(
        new_client, slack, concurrency=ConcurrencyOptions(max_inflight_events=2, per_key_concurrency=2)
    )
    release = asyncio.Event()

    async def hold(_evt: Any, _ctx: Any) -> None:
        await release.wait()

    client.on("message.created", hold)
    deliver(slack, A, B)
    await until(lambda: len(events.of("message.created")) == 2)
    stored.put(A, "v2", **EDITED)
    slack.socket.deliver(
        {
            "type": "message",
            "subtype": "message_changed",
            "channel": CH,
            "ts": "1800000050.000200",
            "message": stored.messages[A][0],
            "previous_message": {"text": "hello", "ts": A},
        }
    )
    slack.socket.deliver(
        {"type": "message", "subtype": "message_deleted", "channel": CH, "deleted_ts": B, "ts": "1800000051.000200"}
    )
    await tick(0.05)
    assert [e for e in events.all if e.type != "message.created"] == []
    release.set()
    await tick(0.02)
    await cold_reconnect(client, slack)
    assert [(e.ts, e.delivery) for e in events.of("message.updated")] == [(A, "backfill")]
    assert [(e.deleted_ts, e.delivery) for e in events.of("message.deleted")] == [(B, "backfill")]


async def test_works_across_a_restart_and_stores_no_content(new_client: Factory) -> None:
    slack = FakeSlack()
    stored = Stored(A)
    stored.serve(slack)
    store = SharedStore()
    client, events = await started(new_client, slack, state_store=store)
    deliver(slack, A)
    await until(lambda: len(events.of("message.created")) == 1)
    await client.stop()
    assert await store.get(f"gabriel:recent:{TEAM}") == json.dumps([[CH, A, None, None]], separators=(",", ":"))
    stored.put(A, "v2", **EDITED)
    _, again = await started(new_client, slack, state_store=store)
    await until(lambda: len(again.of("message.updated")) == 1)


async def test_concludes_nothing_from_an_unreadable_channel_or_a_failed_call(new_client: Factory) -> None:
    slack = FakeSlack()
    stored = Stored()
    stored.serve(slack)
    client, events = await started(new_client, slack)
    deliver(slack, A)
    await until(lambda: len(events.of("message.created")) == 1)
    stored.hidden = True
    await cold_reconnect(client, slack)
    stored.hidden, stored.fail = False, True
    await cold_reconnect(client, slack)
    assert len(slack.calls_to("messages.list")) >= 2
    assert events.of("message.deleted") == [] and events.of("connection.gap") == []


@pytest.mark.parametrize(("limit", "sent"), [(2, [B, C]), (0, None)])
async def test_keeps_the_newest_messages_within_the_limit(
    new_client: Factory, limit: int, sent: list[str] | None
) -> None:
    slack = FakeSlack()
    Stored(A, B, C).serve(slack)
    client, events = await started(new_client, slack, recovery=RecoveryOptions(recent_messages_limit=limit))
    deliver(slack, A, B, C)
    await until(lambda: len(events.of("message.created")) == 3)
    await cold_reconnect(client, slack)
    calls = [json.loads(c.fields["message_ids"]) for c in slack.calls_to("messages.list")]
    assert calls == ([[{"channel": CH, "timestamps": sent}]] if sent else [])


def test_normalizes_the_limit() -> None:
    assert [normalize_recent_limit(v) for v in (None, math.nan, True, -1, 3.9, 5_000, math.inf)] == [
        200, 200, 200, 0, 3, 1_000, 1_000,
    ]  # fmt: skip


async def test_ephemeral_messages_cannot_be_answered_and_leave_no_trace(new_client: Factory) -> None:
    slack = FakeSlack()
    Stored().serve(slack)
    store = SharedStore()
    client = new_client(slack, state_store=store)
    codes: list[str] = []
    llm: list[str] = []

    async def on_message(evt: Any, ctx: Any) -> None:
        if not evt.is_ephemeral:
            return
        llm.append(evt.to_llm_context())
        for write in (lambda: ctx.reply("x"), lambda: ctx.reply_stream(), lambda: ctx.react("eyes")):
            with pytest.raises(GabrielError) as err:
                await write()
            codes.append(err.value.code)

    client.on("message.created", on_message)
    await client.start()
    slack.socket.deliver(message_frame(is_ephemeral=True, user="USLACKBOT", ts=B))
    await until(lambda: len(codes) == 3)
    assert codes == ["INVALID_STATE"] * 3
    assert "visibility: only the user" in llm[0]
    assert slack.calls_to("chat.postMessage") == []
    await client.stop()
    assert await store.keys("gabriel:wm:") == []
    assert await store.get(f"gabriel:recent:{TEAM}") is None


def test_the_clock_includes_system_sleep(monkeypatch: pytest.MonkeyPatch) -> None:
    asked: list[int] = []
    monkeypatch.setattr(time, "clock_gettime", lambda c: asked.append(c) or 5.0, raising=False)
    monkeypatch.setattr(time, "CLOCK_MONOTONIC", 1, raising=False)
    monkeypatch.setattr(time, "CLOCK_BOOTTIME", 7, raising=False)
    monkeypatch.setattr(clock.sys, "platform", "darwin")
    assert clock.awake_and_asleep_clock() == 5.0
    monkeypatch.setattr(clock.sys, "platform", "linux")
    assert clock.awake_and_asleep_clock() == 5.0
    assert asked == [1, 7]
    monkeypatch.setattr(clock.sys, "platform", "win32")
    assert clock.awake_and_asleep_clock() > 0
    assert len(asked) == 2


async def test_a_ticket_received_before_a_long_sleep_is_not_used_after_it(
    slack: FakeSlack, make_core: Callable[..., Any]
) -> None:
    core = make_core(slack, ws_timings=WsTimings(backoff_base=0.01))
    asleep = 0.0
    real = core.ws._now
    core.ws._now = lambda: real() + asleep
    await core.connect()
    await until(core.ws.is_connected)
    slack.socket.deliver({"type": "reconnect_url", "url": "wss://ws.slack.test/?frt=TICKET"})
    await tick(0.01)
    core.ws.mark_ready(False)
    asleep = 600.0
    slack.socket.server_close(1006)
    await until(lambda: len(slack.sockets) == 2)
    assert "frt=" not in slack.sockets[1].url


def test_the_connection_uses_the_sleep_aware_clock(slack: FakeSlack, make_core: Callable[..., Any]) -> None:
    assert make_core(slack).ws._now is clock.awake_and_asleep_clock
