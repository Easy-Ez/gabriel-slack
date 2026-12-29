"""Reading past messages: reactions and thread paging (spec/behavior.md §10.2)."""

from __future__ import annotations

import re
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any

import httpx
import pytest

from gabriel import MessageReaction, ReadPolicy, ScopePolicy, ThreadContext, ThreadMessage, UserRef
from gabriel.client.client import GabrielClient
from gabriel.errors import GabrielError
from harness import FakeSlack, json_response, make_client

Started = Callable[[FakeSlack], Awaitable[GabrielClient]]

CH = "C0GENERAL01"
ROOT = "1800000000.000100"
REACTIONS: list[dict[str, Any]] = [
    {"name": "eyes", "count": 2, "users": ["U0ALICE0001", "U0BOB000001"]},
    {"name": "wave::skin-tone-2", "count": 60, "users": ["U0BOB000001"]},
    {"name": "tada", "count": 1, "users": ["U0NOBODY001"]},
]
#: ``REACTIONS`` as (emoji, count, [(user ID, display name)]).
RESOLVED = [
    ("eyes", 2, [("U0ALICE0001", "Alice"), ("U0BOB000001", "Bob")]),
    ("wave::skin-tone-2", 60, [("U0BOB000001", "Bob")]),
    ("tada", 1, [("U0NOBODY001", None)]),
]
REACTED: dict[str, Any] = {
    "ts": "1800000002.000100",
    "user": "U0ALICE0001",
    "text": "with",
    "reactions": REACTIONS,
}
PLAIN: dict[str, Any] = {"ts": "1800000001.000100", "user": "U0ALICE0001", "text": "without"}


@pytest.fixture
async def started() -> AsyncIterator[Started]:
    running: list[tuple[FakeSlack, GabrielClient]] = []

    async def factory(slack: FakeSlack) -> GabrielClient:
        client: GabrielClient = make_client(slack)
        running.append((slack, client))
        await client.start()
        return client

    yield factory
    for slack, client in running:
        await client.stop(drain=0.1)
        await slack.aclose()


def summary(reactions: list[MessageReaction]) -> list[tuple[str, int, list[tuple[str, str | None]]]]:
    return [(r.emoji, r.count, [(u.id, u.display_name) for u in r.users]) for r in reactions]


def with_history(messages: list[dict[str, Any]]) -> FakeSlack:
    return FakeSlack().on("conversations.history", lambda _f, _n: {"ok": True, "has_more": False, "messages": messages})


def reply_ts(i: int) -> str:
    return f"{1_800_000_000 + i}.000100"


def thread(n: int, **root: Any) -> list[dict[str, Any]]:
    """A root and ``n`` replies, ``r1`` … ``rn``."""
    return [
        {"ts": ROOT, "thread_ts": ROOT, "user": "U0ALICE0001", "text": "root", **root},
        *({"ts": reply_ts(i), "thread_ts": ROOT, "user": "U0BOB000001", "text": f"r{i}"} for i in range(1, n + 1)),
    ]


def replies(first: int, last: int) -> list[str]:
    return [f"r{i}" for i in range(first, last + 1)]


def texts(messages: list[ThreadMessage]) -> list[str]:
    return [m.markdown for m in messages]


def transcript_texts(ctx: ThreadContext) -> list[str]:
    return re.findall(r"^  (root|r\d+)$", ctx.formatted_transcript, re.MULTILINE)


# --------------------------------------------------------------------------------------- reactions


async def test_history_carries_reactions(started: Started) -> None:
    slack = with_history([REACTED, PLAIN])
    client = await started(slack)
    first, second = (await client.channels.get_history(CH)).messages
    assert summary(first.reactions) == RESOLVED
    assert first.reactions[2].users == [UserRef(id="U0NOBODY001")]
    assert second.reactions == []
    assert [summary(m.reactions) async for m in client.channels.iterate_history(CH)] == [RESOLVED, []]
    # One batch for everybody on the page, and no extra request per message.
    lookups = [c for c in slack.edge_calls if "U0NOBODY001" in (c.body.get("updated_ids") or {})]
    assert len(lookups) == 1
    assert slack.calls_to("reactions.get") == []


async def test_reactions_keep_the_user_ids_when_the_user_lookup_fails(started: Started) -> None:
    slack = with_history([REACTED])
    handle = slack.handle

    async def failing(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/users/info"):
            return json_response({"ok": False, "error": "internal_error"})
        return await handle(request)

    slack.handle = failing  # type: ignore[method-assign]
    client = await started(slack)
    message = (await client.channels.get_history(CH)).messages[0]
    assert message.markdown == "with"
    assert message.reactions[0] == MessageReaction(
        emoji="eyes", count=2, users=[UserRef(id="U0ALICE0001"), UserRef(id="U0BOB000001")]
    )


async def test_messages_by_timestamp_and_activity_entries_carry_reactions(started: Started) -> None:
    slack = FakeSlack()
    slack.on("messages.list", lambda _f, _n: {"ok": True, "messages_data": {CH: {"messages": [REACTED, PLAIN]}}})
    item = {"type": "message_reaction", "message": {"ts": REACTED["ts"], "channel": CH}}
    slack.on("activity.feed", lambda _f, _n: {"ok": True, "items": [{"key": "k", "feed_ts": ROOT, "item": item}]})
    client = await started(slack)
    got = await client.channels.get_messages(CH, [REACTED["ts"], PLAIN["ts"]])
    assert [summary(m.reactions) for m in got] == [RESOLVED, []]
    message = (await client.activity.list(["message_reaction"])).items[0].message
    assert message is not None and summary(message.reactions) == RESOLVED


async def test_threads_carry_reactions_but_the_transcript_does_not(started: Started) -> None:
    client = await started(FakeSlack().serve_thread(thread(1, reactions=REACTIONS)))
    agent = client.scope(ScopePolicy(read=ReadPolicy(channels=[CH])))
    for threads in (client.threads, agent.threads):
        ctx = await threads.get_context(CH, ROOT)
        assert [summary(m.reactions) for m in ctx.messages] == [RESOLVED, []]
        assert not re.search("eyes|tada|wave", ctx.formatted_transcript)
        assert [summary(m.reactions) async for m in threads.iterate_replies(CH, ROOT)] == [RESOLVED, []]


async def test_malformed_reactions_are_skipped(started: Started) -> None:
    good = {"name": "eyes", "count": 1, "users": ["U0ALICE0001", 7, None]}
    bad: list[Any] = [
        None,
        "eyes",
        3,
        {},
        {"count": 1, "users": []},
        {"name": "", "count": 1, "users": []},
        {"name": "a", "count": "1", "users": []},
        {"name": "a", "count": True, "users": []},
        {"name": "a", "users": []},
        {"name": "a", "count": 1},
        {"name": "a", "count": 1, "users": "U0ALICE0001"},
    ]
    values: list[Any] = [[*bad, good], "nope", {"name": "eyes"}, None]
    client = await started(
        with_history([{**PLAIN, "ts": reply_ts(9 - i), "reactions": v} for i, v in enumerate(values)])
    )
    got = [summary(m.reactions) for m in (await client.channels.get_history(CH)).messages]
    assert got == [[("eyes", 1, [("U0ALICE0001", "Alice")])], [], [], []]


async def test_search_hits_have_no_reactions_and_cost_no_lookup(started: Started) -> None:
    slack = FakeSlack()
    slack.on(
        "search.modules.messages",
        lambda _f, _n: {"ok": True, "items": [{"channel": {"id": CH}, "messages": [REACTED]}]},
    )
    client = await started(slack)
    (hit,) = (await client.search.messages("with")).items
    assert not hasattr(hit, "reactions")
    assert not any("U0NOBODY001" in (c.body.get("updated_ids") or {}) for c in slack.edge_calls)


# ------------------------------------------------------------------------------------ thread paging

root_counts = pytest.mark.parametrize("root_counts", [False, True], ids=["root-extra", "root-counts"])


@root_counts
async def test_thread_context_across_pages(started: Started, root_counts: bool) -> None:
    slack = FakeSlack().serve_thread(thread(350), root_counts=root_counts)
    client = await started(slack)
    ctx = await client.threads.get_context(CH, ROOT, limit=250)
    assert texts(ctx.messages) == ["root", *replies(101, 350)]
    assert transcript_texts(ctx) == ["root", *replies(101, 350)]
    assert (ctx.root_ts, ctx.has_more) == (ROOT, True)
    assert [p.id for p in ctx.participants] == ["U0ALICE0001", "U0BOB000001"]
    calls = slack.calls_to("conversations.replies")
    assert len(calls) == 2
    assert calls[0].fields["inclusive"] == "true" and "latest" not in calls[0].fields


@root_counts
@pytest.mark.parametrize(
    ("limit", "first", "has_more"),
    [(1, 350, True), (200, 151, True), (349, 2, True), (350, 1, False), (1000, 1, False)],
)
async def test_limit_counts_replies_only(
    started: Started, root_counts: bool, limit: int, first: int, has_more: bool
) -> None:
    client = await started(FakeSlack().serve_thread(thread(350), root_counts=root_counts))
    ctx = await client.threads.get_context(CH, ROOT, limit=limit)
    assert texts(ctx.messages) == ["root", *replies(first, 350)]
    assert ctx.has_more is has_more


@root_counts
async def test_latest_reads_further_back(started: Started, root_counts: bool) -> None:
    slack = FakeSlack().serve_thread(thread(350), root_counts=root_counts)
    client = await started(slack)
    agent = client.scope(ScopePolicy(read=ReadPolicy(channels=[CH])))
    ctx = await agent.threads.get_context(CH, ROOT, limit=250, latest=reply_ts(300))
    assert texts(ctx.messages) == ["root", *replies(50, 299)]
    assert ctx.has_more is True
    for call in slack.calls_to("conversations.replies"):
        assert (call.fields["latest"], call.fields["inclusive"]) == (reply_ts(300), "false")

    rest = await client.threads.get_context(CH, ROOT, limit=250, latest=ctx.messages[1].ts)
    assert texts(rest.messages) == ["root", *replies(1, 49)]
    assert rest.has_more is False


@root_counts
@pytest.mark.parametrize("latest", [reply_ts(1), "1800000000.500000"])
async def test_latest_not_after_the_first_reply_leaves_the_root(
    started: Started, root_counts: bool, latest: str
) -> None:
    client = await started(FakeSlack().serve_thread(thread(5), root_counts=root_counts))
    ctx = await client.threads.get_context(CH, ROOT, latest=latest)
    assert texts(ctx.messages) == ["root"]
    assert ctx.has_more is False


@root_counts
async def test_iterate_replies_yields_everything_once_newer_pages_first(started: Started, root_counts: bool) -> None:
    client = await started(FakeSlack().serve_thread(thread(25), root_counts=root_counts))
    got = [m.markdown async for m in client.threads.iterate_replies(CH, ROOT, page_size=10)]
    size = 9 if root_counts else 10
    assert got[: size + 1] == ["root", *replies(26 - size, 25)]
    assert len(got) == 26
    assert set(got) == {"root", *replies(1, 25)}


async def test_malformed_latest_is_rejected_before_calling_slack(started: Started) -> None:
    slack = FakeSlack()
    client = await started(slack)
    with pytest.raises(GabrielError) as info:
        await client.threads.get_context(CH, ROOT, latest="yesterday")
    assert info.value.code == "INVALID_ARGUMENT"
    assert slack.calls_to("conversations.replies") == []


async def test_reads_from_the_root_when_a_reply_timestamp_returns_that_reply_alone(started: Started) -> None:
    messages = thread(3)
    slack = FakeSlack().on(
        "conversations.replies",
        lambda f, _n: {
            "ok": True,
            "has_more": False,
            "messages": messages if f["ts"] == ROOT else [m for m in messages if m["ts"] == f["ts"]],
        },
    )
    client = await started(slack)
    ctx = await client.threads.get_context(CH, reply_ts(2))
    assert ctx.root_ts == ROOT
    assert texts(ctx.messages) == ["root", "r1", "r2", "r3"]
    assert [c.fields["ts"] for c in slack.calls_to("conversations.replies")] == [reply_ts(2), ROOT]


async def test_stops_when_slack_repeats_a_cursor(started: Started) -> None:
    slack = FakeSlack().on(
        "conversations.replies",
        lambda _f, _n: {
            "ok": True,
            "has_more": True,
            "messages": thread(1),
            "response_metadata": {"next_cursor": "same"},
        },
    )
    client = await started(slack)
    ctx = await client.threads.get_context(CH, ROOT)
    assert texts(ctx.messages) == ["root", "r1"]
    assert ctx.has_more is True
    assert len(slack.calls_to("conversations.replies")) == 2
