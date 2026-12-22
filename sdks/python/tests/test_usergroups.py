"""usergroups.list (port of sdks/node/test/usergroups.test.ts)."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any

import pytest

from gabriel import GabrielError, HydrationOptions, MessageCreatedEvent, UsergroupRef
from gabriel.client.client import GabrielClient
from gabriel.client.scope import ReadPolicy, ScopePolicy, WritePolicy
from harness import SELF, FakeSlack, make_client, message_frame, until

Started = Callable[..., Awaitable[tuple[FakeSlack, GabrielClient]]]

ONCALL: dict[str, Any] = {
    "id": "S0ONCALL001",
    "handle": "oncall",
    "name": "On-call",
    "date_delete": 0,
    "users": [SELF],
}
DESIGN: dict[str, Any] = {"id": "S0DESIGN001", "handle": "design", "date_delete": 0}


@pytest.fixture
async def started() -> AsyncIterator[Started]:
    clients: list[GabrielClient] = []
    fakes: list[FakeSlack] = []

    async def factory(slack: FakeSlack | None = None, **extra: Any) -> tuple[FakeSlack, GabrielClient]:
        fake = slack or FakeSlack()
        fakes.append(fake)
        client = make_client(fake, **extra)
        clients.append(client)
        await client.start()
        return fake, client

    yield factory
    for c in clients:
        try:
            await c.stop(drain=0.1)
        except Exception:
            pass
    for f in fakes:
        await f.aclose()


def no_preload() -> dict[str, Any]:
    return {"hydration": HydrationOptions(preload_usergroups=False)}


def with_groups(*groups: dict[str, Any]) -> FakeSlack:
    slack = FakeSlack()
    slack.on("usergroups.list", lambda _f, _n: {"ok": True, "usergroups": list(groups)})
    return slack


def reads(slack: FakeSlack) -> int:
    return len(slack.calls_to("usergroups.list"))


async def handles(client: GabrielClient) -> list[str]:
    return [g.handle for g in await client.usergroups.list()]


async def deliver(slack: FakeSlack, client: GabrielClient, frame: dict[str, Any]) -> None:
    """Delivers a frame and waits until the client has handled it."""
    seen: list[Any] = []
    off = client.core.on_raw_frame(seen.append)
    slack.socket.deliver(frame)
    await until(lambda: len(seen) > 0)
    off()


async def test_answers_from_the_preload_and_returns_copies(started: Started) -> None:
    slack, client = await started(
        with_groups(
            ONCALL,
            DESIGN,
            {"id": "S0RETIRED01", "handle": "retired", "date_delete": 1_700_000_000},
            {"id": "S0NOHANDLE1", "handle": ""},
        )
    )
    groups = await client.usergroups.list()
    assert groups == [
        UsergroupRef(id="S0ONCALL001", handle="oncall", name="On-call", is_member=True),
        UsergroupRef(id="S0DESIGN001", handle="design"),
    ]
    groups[0].handle = "changed"
    assert await handles(client) == ["oncall", "design"]
    assert reads(slack) == 1


async def test_concurrent_calls_share_one_read_when_the_preload_is_off(started: Started) -> None:
    slack, client = await started(**no_preload())
    assert reads(slack) == 0
    a, b = await asyncio.gather(client.usergroups.list(), client.usergroups.list())
    assert a == b == [UsergroupRef(id="S0ONCALL001", handle="oncall", is_member=True)]
    assert reads(slack) == 1


async def test_a_cancelled_call_does_not_cancel_the_read_for_others(started: Started) -> None:
    gate = asyncio.Event()

    async def slow(_f: dict[str, str], _n: int) -> dict[str, Any]:
        await gate.wait()
        return {"ok": True, "usergroups": [ONCALL]}

    slack = FakeSlack()
    slack.on("usergroups.list", slow)
    _, client = await started(slack, **no_preload())
    first = asyncio.ensure_future(client.usergroups.list())
    second = asyncio.ensure_future(client.usergroups.list())
    await until(lambda: reads(slack) == 1)
    first.cancel()
    gate.set()
    assert [g.handle for g in await second] == ["oncall"]
    assert reads(slack) == 1


async def test_fails_when_unreadable_and_tries_again(started: Started) -> None:
    slack = FakeSlack()
    broken = [True]
    slack.on(
        "usergroups.list",
        lambda _f, _n: {"ok": False, "error": "missing_scope"} if broken[0] else {"ok": True, "usergroups": [ONCALL]},
    )
    _, client = await started(slack)  # the failed preload does not fail start()
    with pytest.raises(GabrielError):
        await client.usergroups.list()
    broken[0] = False
    assert await handles(client) == ["oncall"]


async def test_single_events_are_not_the_whole_list(started: Started) -> None:
    slack, client = await started(with_groups(ONCALL, DESIGN), **no_preload())
    await deliver(slack, client, {"type": "subteam_updated", "subteam": DESIGN})
    assert sorted(await handles(client)) == ["design", "oncall"]
    assert reads(slack) == 1


async def test_follows_group_and_membership_events(started: Started) -> None:
    slack, client = await started()
    await deliver(slack, client, {"type": "subteam_created", "subteam": DESIGN})
    assert await handles(client) == ["oncall", "design"]
    await deliver(slack, client, {"type": "subteam_updated", "subteam": {**DESIGN, "handle": "designers"}})
    assert await handles(client) == ["oncall", "designers"]
    await deliver(slack, client, {"type": "subteam_self_removed", "subteam_id": "S0ONCALL001"})
    assert (await client.usergroups.list())[0].is_member is False

    await deliver(slack, client, {"type": "subteam_updated", "subteam": {**ONCALL, "date_delete": 1_700_000_000}})
    assert await handles(client) == ["designers"]
    rendered: list[str] = []
    client.on(MessageCreatedEvent, lambda e, _ctx: rendered.append(e.markdown))
    slack.socket.deliver(message_frame(text="<!subteam^S0ONCALL001> look"))
    await until(lambda: len(rendered) == 1)
    assert rendered == ["@oncall look"]

    await deliver(slack, client, {"type": "subteam_updated", "subteam": ONCALL})
    assert await handles(client) == ["oncall", "designers"]
    assert reads(slack) == 1


async def test_events_during_the_read_win(started: Started) -> None:
    gate = asyncio.Event()

    async def slow(_f: dict[str, str], _n: int) -> dict[str, Any]:
        await gate.wait()
        return {"ok": True, "usergroups": [ONCALL, DESIGN]}

    slack = FakeSlack()
    slack.on("usergroups.list", slow)
    _, client = await started(slack, **no_preload())
    pending = asyncio.ensure_future(client.usergroups.list())
    await until(lambda: reads(slack) == 1)
    await deliver(slack, client, {"type": "subteam_updated", "subteam": {**DESIGN, "handle": "designers"}})
    await deliver(slack, client, {"type": "subteam_self_removed", "subteam_id": "S0ONCALL001"})
    gate.set()
    assert await pending == [
        UsergroupRef(id="S0DESIGN001", handle="designers"),
        UsergroupRef(id="S0ONCALL001", handle="oncall", name="On-call", is_member=False),
    ]


async def test_reads_again_after_a_cold_reconnect(started: Started) -> None:
    slack = FakeSlack()
    slack.on(
        "usergroups.list",
        lambda _f, n: {"ok": True, "usergroups": [ONCALL, DESIGN] if n == 1 else [{**ONCALL, "handle": "on-call"}]},
    )
    _, client = await started(slack)
    slack.socket.server_close(1006)  # no frt ticket → cold reconnect
    await until(lambda: len(slack.sockets) == 2 and client.health().status == "healthy")
    assert await handles(client) == ["on-call"]
    assert reads(slack) == 2


async def test_is_readable_from_every_scoped_view(started: Started) -> None:
    _, client = await started()
    agent = client.scope(
        ScopePolicy(read=ReadPolicy(channels=[], allow_search=False), write=WritePolicy(allowed_actions=[]))
    )
    assert [g.id for g in await agent.usergroups.list()] == ["S0ONCALL001"]
