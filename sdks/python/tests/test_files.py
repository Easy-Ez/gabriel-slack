"""Files with a message (spec/behavior.md §9.2; port of sdks/node/test/files.test.ts)."""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any

import pytest

from gabriel import MAX_FILES_PER_MESSAGE, AttributionPreset, GabrielClient, MessageCreatedEvent, UploadFile
from gabriel.client.files import FilesApi
from gabriel.client.scope import ScopePolicy, WritePolicy
from gabriel.errors import GabrielError
from harness import SELF, FakeSlack, make_client, message_frame, tick, until

PAIMON: AttributionPreset = {"name": "Paimon", "role": "Assistant"}
SHARE_TS = "1800000100.000200"

Started = Callable[..., Awaitable[tuple[FakeSlack, GabrielClient]]]


def uploading_slack(*, shares: bool = False) -> FakeSlack:
    """A fake Slack that accepts uploads; ``shares`` decides whether completeUpload names the message ts."""
    slack = FakeSlack()
    counter = {"n": 0}

    def get_upload_url(f: dict[str, str], _n: int) -> dict[str, Any]:
        counter["n"] += 1
        file_id = f"F0FILE0000{counter['n']}"
        return {"ok": True, "file": file_id, "upload_url": f"https://files.slack.com/upload/v1/{file_id}"}

    def complete_upload(f: dict[str, str], _n: int) -> dict[str, Any]:
        files = json.loads(f["files"])
        channel = f.get("channel")
        share = {"shares": {"public": {channel: [{"ts": SHARE_TS}]}}} if channel and shares else {}
        return {
            "ok": True,
            "files": [
                {
                    "id": x["id"],
                    "name": x["title"],
                    "title": x["title"],
                    "mimetype": "image/png",
                    "url_private": f"https://files.slack.com/files-pri/T-{x['id']}/x.png",
                    **share,
                }
                for x in files
            ],
        }

    slack.on("files.getUploadURL", get_upload_url)
    slack.on("files.completeUpload", complete_upload)
    return slack


@pytest.fixture
async def started() -> AsyncIterator[Started]:
    clients: list[GabrielClient] = []
    fakes: list[FakeSlack] = []

    async def factory(slack: FakeSlack | None = None, **extra: Any) -> tuple[FakeSlack, GabrielClient]:
        fake = slack or uploading_slack()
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


def pngs(*names: str) -> list[UploadFile]:
    return [UploadFile(name, bytes([0x89, 0x50, 0x4E, 0x47, i]), mime_type="image/png") for i, name in enumerate(names)]


def blocks_of(fields: dict[str, str]) -> list[dict[str, Any]]:
    blocks: list[dict[str, Any]] = json.loads(fields["blocks"])
    return blocks


async def test_shares_several_files_and_formatted_text_in_one_message(started: Started) -> None:
    slack, client = await started(uploading_slack(shares=True))
    res = await client.files.upload_many(pngs("a.png", "b.png"), channel="C0GENERAL01", markdown="Two **screenshots**:")

    assert [c.fields["filename"] for c in slack.calls_to("files.getUploadURL")] == ["a.png", "b.png"]
    assert [path for path, _ in slack.uploads] == ["/upload/v1/F0FILE00001", "/upload/v1/F0FILE00002"]
    complete = slack.calls_to("files.completeUpload")
    assert len(complete) == 1
    assert json.loads(complete[0].fields["files"]) == [
        {"id": "F0FILE00001", "title": "a.png"},
        {"id": "F0FILE00002", "title": "b.png"},
    ]
    assert complete[0].fields["channel"] == "C0GENERAL01"
    assert blocks_of(complete[0].fields) == [{"type": "markdown", "text": "Two **screenshots**:"}]
    assert len(complete[0].fields["client_msg_id"]) == 36
    assert slack.calls_to("chat.postMessage") == []

    assert res.channel == "C0GENERAL01"
    assert res.ts == SHARE_TS
    assert [f.id for f in res.files] == ["F0FILE00001", "F0FILE00002"]


async def test_attribution_line_thread_and_overrides(started: Started) -> None:
    slack, client = await started(uploading_slack(shares=True), attribution=PAIMON)
    await client.files.upload_many(
        pngs("a.png"), channel="C0GENERAL01", thread_ts="1800000001.000100", markdown="see *these*"
    )
    first = slack.calls_to("files.completeUpload")[0].fields
    assert first["thread_ts"] == "1800000001.000100"
    assert blocks_of(first) == [
        {
            "type": "context",
            "block_id": "gabriel.attribution.unconfirmed",
            "elements": [
                {"type": "mrkdwn", "text": f":robot_face: Paimon (Assistant) · sent for <@{SELF}> · not reviewed"}
            ],
        },
        {"type": "markdown", "text": "see *these*"},
    ]

    await client.files.upload_many(
        pngs("b.png"), channel="C0GENERAL01", markdown="ok", attribution={"review": "confirmed"}
    )
    assert blocks_of(slack.calls_to("files.completeUpload")[1].fields)[0]["block_id"] == "gabriel.attribution.confirmed"

    await client.files.upload_many(pngs("c.png"), channel="C0GENERAL01", markdown="plain", attribution=False)
    assert blocks_of(slack.calls_to("files.completeUpload")[2].fields) == [{"type": "markdown", "text": "plain"}]

    # Files alone still carry the line, so an agent's share stays marked.
    await client.files.upload_many(pngs("d.png"), channel="C0GENERAL01")
    assert [b["type"] for b in blocks_of(slack.calls_to("files.completeUpload")[3].fields)] == ["context"]


async def test_learns_the_ts_from_this_clients_echo_which_is_not_delivered(started: Started) -> None:
    slack, client = await started()
    origins: list[str] = []
    client.on(MessageCreatedEvent, lambda e, _ctx: origins.append(e.origin))
    pending = asyncio.ensure_future(client.files.upload_many(pngs("a.png"), channel="C0GENERAL01", markdown="hi"))
    await until(lambda: len(slack.calls_to("files.completeUpload")) == 1)
    cmid = slack.calls_to("files.completeUpload")[0].fields["client_msg_id"]
    await tick(0.02)
    slack.socket.deliver(
        message_frame(user=SELF, ts="1800000200.000300", client_msg_id=cmid, text="hi", files=[{"id": "F0FILE00001"}])
    )
    res = await pending
    assert res.ts == "1800000200.000300"
    await tick(0.05)
    assert origins == []


async def test_returns_without_a_ts_when_nothing_names_it(started: Started) -> None:
    _slack, client = await started()
    t0 = time.monotonic()
    res = await client.files.upload_many(pngs("a.png"), channel="C0GENERAL01", message_timeout=0.06)
    assert res.ts is None
    assert res.channel == "C0GENERAL01"
    assert time.monotonic() - t0 >= 0.05


async def test_does_not_wait_for_an_echo_without_a_socket() -> None:
    slack = uploading_slack()
    client = make_client(slack)
    try:
        await client.core.initialize()  # signed in, socket never opened
        assert client.core.ws_state == "DISCONNECTED"
        t0 = time.monotonic()
        res = await client.files.upload_many(pngs("a.png"), channel="C0GENERAL01", message_timeout=2.0)
        assert res.ts is None
        assert time.monotonic() - t0 < 1.0
    finally:
        await client.core.close()
        await slack.aclose()


async def test_uploads_without_sharing_when_no_channel_is_given(started: Started) -> None:
    slack, client = await started(uploading_slack(), attribution=PAIMON)
    res = await client.files.upload_many(pngs("a.png", "b.png"))
    call = slack.calls_to("files.completeUpload")[0].fields
    assert "channel" not in call
    assert "blocks" not in call
    assert [f.id for f in res.files] == ["F0FILE00001", "F0FILE00002"]
    assert res.channel is None
    assert res.ts is None


@pytest.mark.parametrize(
    ("label", "kwargs", "message"),
    [
        ("no files", {"files": [], "channel": "C0GENERAL01"}, "1 to 10 files"),
        (
            "too many files",
            {"files": pngs(*[f"{i}.png" for i in range(MAX_FILES_PER_MESSAGE + 1)]), "channel": "C0GENERAL01"},
            "1 to 10 files",
        ),
        ("markdown without channel", {"files": pngs("a.png"), "markdown": "hi"}, "requires `channel`"),
        ("thread_ts without channel", {"files": pngs("a.png"), "thread_ts": "1800000001.000100"}, "requires `channel`"),
        ("blank markdown", {"files": pngs("a.png"), "channel": "C0GENERAL01", "markdown": "  "}, "non-empty"),
        ("path in a filename", {"files": pngs("a.png", "../b.png"), "channel": "C0GENERAL01"}, "path separators"),
        ("bad channel", {"files": pngs("a.png"), "channel": "general"}, "channel"),
        ("negative wait", {"files": pngs("a.png"), "channel": "C0GENERAL01", "message_timeout": -1}, "message_timeout"),
        ("not an UploadFile", {"files": [{"filename": "a.png"}], "channel": "C0GENERAL01"}, "UploadFile"),
    ],
)
async def test_rejects_bad_arguments_before_uploading(
    started: Started, label: str, kwargs: dict[str, Any], message: str
) -> None:
    slack, client = await started()
    files = kwargs.pop("files")
    with pytest.raises(GabrielError, match=message) as info:
        await client.files.upload_many(files, **kwargs)
    assert info.value.code == "INVALID_ARGUMENT", label
    assert slack.calls_to("files.getUploadURL") == []


async def test_refuses_text_longer_than_one_message(started: Started) -> None:
    slack, client = await started(uploading_slack(), attribution=PAIMON)
    with pytest.raises(GabrielError) as info:
        await client.files.upload_many(pngs("a.png"), channel="C0GENERAL01", markdown="word " * 2_400)
    assert info.value.code == "MSG_TOO_LONG"
    assert slack.calls_to("files.getUploadURL") == []


async def test_names_the_file_that_failed_and_shares_nothing(started: Started) -> None:
    slack = uploading_slack()
    slack.upload_status = lambda n: 413 if n == 2 else 200
    _slack, client = await started(slack)
    with pytest.raises(GabrielError) as info:
        await client.files.upload_many(pngs("a.png", "b.png", "c.png"), channel="C0GENERAL01", markdown="x")
    assert info.value.code == "SLACK_API_ERROR"
    assert str(info.value) == "file 2 of 3 (b.png): file upload failed (HTTP 413)"
    assert slack.calls_to("files.completeUpload") == []


async def test_maps_a_workspace_that_forbids_uploads_to_permission_denied(started: Started) -> None:
    slack = uploading_slack()
    slack.on("files.completeUpload", lambda _f, _n: {"ok": False, "error": "file_uploads_disabled"})
    _slack, client = await started(slack)
    with pytest.raises(GabrielError) as info:
        await client.files.upload_many(pngs("a.png"), channel="C0GENERAL01")
    assert info.value.code == "PERMISSION_DENIED"
    assert info.value.raw_slack_error == "file_uploads_disabled"


async def test_update_and_delete_work_on_the_share_message(started: Started) -> None:
    slack, client = await started(uploading_slack(shares=True), attribution=PAIMON)
    slack.on("chat.delete", lambda _f, _n: {"ok": True})
    res = await client.files.upload_many(pngs("a.png"), channel="C0GENERAL01", markdown="v1")
    assert res.ts is not None
    await client.chat.update("C0GENERAL01", res.ts, "v2")
    await client.chat.delete("C0GENERAL01", res.ts)
    update = slack.calls_to("chat.update")[0].fields
    assert update["ts"] == SHARE_TS
    assert [b["type"] for b in blocks_of(update)] == ["context", "markdown"]
    assert slack.calls_to("chat.delete")[0].fields["ts"] == SHARE_TS


async def test_upload_still_sends_its_intro_as_plain_text_without_attribution(started: Started) -> None:
    slack, client = await started(uploading_slack(), attribution=PAIMON)
    info = await client.files.upload("notes.txt", "hello\n", channel="C0GENERAL01", intro_markdown="*not bold*")
    assert info.id == "F0FILE00001"
    assert b"hello\n" in slack.uploads[0][1]
    call = slack.calls_to("files.completeUpload")[0].fields
    assert json.loads(call["files"]) == [{"id": "F0FILE00001", "title": "notes.txt"}]
    assert blocks_of(call) == [
        {
            "type": "rich_text",
            "elements": [{"type": "rich_text_section", "elements": [{"type": "text", "text": "*not bold*"}]}],
        }
    ]


async def test_scoped_upload_many(started: Started) -> None:
    slack, client = await started(uploading_slack(shares=True), attribution=PAIMON)
    open_view = client.scope(ScopePolicy(write=WritePolicy(disclosure_suffix="\n_ai_")))
    await open_view.files.upload_many(pngs("a.png"), channel="C0GENERAL01", markdown="chart")
    assert blocks_of(slack.calls_to("files.completeUpload")[0].fields)[1] == {"type": "markdown", "text": "chart\n_ai_"}
    with pytest.raises(GabrielError) as info:
        await open_view.files.upload_many(pngs("a.png"), channel="C0GENERAL01", markdown="x", attribution=False)
    assert info.value.code == "SCOPE_POLICY_VIOLATION"

    agent = client.scope(ScopePolicy(write=WritePolicy(target_scope="trigger_thread_only")))
    with pytest.raises(GabrielError) as info:
        await agent.files.upload_many(pngs("a.png"), channel="C0GENERAL01")
    assert info.value.code == "SCOPE_POLICY_VIOLATION"
    results: list[str] = []

    async def handler(evt: MessageCreatedEvent, _ctx: Any) -> None:
        async def try_it(label: str, aw: Awaitable[Any]) -> None:
            try:
                await aw
                results.append(f"{label}:ok")
            except GabrielError as err:
                results.append(f"{label}:{err.code}")

        await try_it(
            "thread", agent.files.upload_many(pngs("a.png"), channel=evt.channel.id, thread_ts=evt.ts, markdown="here")
        )
        await try_it("top-level", agent.files.upload_many(pngs("a.png"), channel=evt.channel.id, markdown="here"))

    client.on("message.created", handler)
    slack.socket.deliver(message_frame())
    await until(lambda: len(results) == 2)
    assert results == ["thread:ok", "top-level:SCOPE_POLICY_VIOLATION"]


async def _cold_reconnect(client: GabrielClient, slack: FakeSlack) -> None:
    sockets = len(slack.sockets)
    client.core.ws.mark_ready(False)
    slack.socket.server_close(1006)  # no fast-reconnect ticket → cold reconnect
    await until(lambda: len(slack.sockets) == sockets + 1, timeout=5.0, label="reconnect")


async def test_threads_it_shares_into_join_the_recovery_activity_list(started: Started) -> None:
    slack = uploading_slack(shares=True)
    slack.on("conversations.replies", lambda _f, _n: {"ok": True, "has_more": False, "messages": []})
    slack, client = await started(slack)
    await client.files.upload_many(
        pngs("a.png"), channel="C0GENERAL01", thread_ts="1800000001.000100", markdown="chart"
    )
    await client.files.upload("b.txt", "b", channel="C0GENERAL01", thread_ts="1800000002.000100")
    await client.files.upload_many(pngs("c.png"), channel="C0GENERAL01", markdown="top level")

    before = len(slack.calls_to("conversations.replies"))
    await _cold_reconnect(client, slack)
    await until(lambda: len(slack.calls_to("conversations.replies")) >= before + 2)
    await tick(0.02)
    fetched = sorted(c.fields["ts"] for c in slack.calls_to("conversations.replies")[before:])
    assert fetched == ["1800000001.000100", "1800000002.000100"]


async def test_approval_hook_sees_text_thread_and_file_names(started: Started) -> None:
    slack, client = await started(uploading_slack(shares=True))
    seen: list[tuple[str, dict[str, Any]]] = []

    async def approval(action: str, params: dict[str, Any]) -> bool:
        seen.append((action, params))
        return "secret" not in (params.get("markdown") or "")

    agent = client.scope(ScopePolicy(write=WritePolicy(disclosure_suffix="\n_ai_"), approval=approval))
    await agent.files.upload_many(
        pngs("a.png", "b.png"), channel="C0GENERAL01", thread_ts="1800000001.000100", markdown="chart"
    )
    await agent.files.upload(
        "notes.txt", "hi", channel="C0GENERAL01", thread_ts="1800000001.000100", intro_markdown="notes"
    )
    assert seen == [
        (
            "files.upload",
            {
                "filenames": ["a.png", "b.png"],
                "channel": "C0GENERAL01",
                "thread_ts": "1800000001.000100",
                "markdown": "chart",
            },
        ),
        (
            "files.upload",
            {
                "filename": "notes.txt",
                "channel": "C0GENERAL01",
                "thread_ts": "1800000001.000100",
                "intro_markdown": "notes",
            },
        ),
    ]

    uploads = len(slack.uploads)
    with pytest.raises(GabrielError) as info:
        await agent.files.upload_many(pngs("a.png"), channel="C0GENERAL01", markdown="the secret")
    assert info.value.code == "SCOPE_POLICY_VIOLATION"
    assert len(slack.uploads) == uploads


@pytest.mark.parametrize("form", ["positional", "keyword"])
async def test_files_api_still_accepts_a_client_msg_id_callback(started: Started, form: str) -> None:
    slack, client = await started()
    ids: list[str] = []
    hydrator = client._hydrator
    api = (
        FilesApi(client.core, hydrator, ids.append)
        if form == "positional"
        else FilesApi(client.core, hydrator, on_client_msg_id=ids.append)
    )
    await api.upload("a.txt", "a", channel="C0GENERAL01")
    assert ids == [slack.calls_to("files.completeUpload")[0].fields["client_msg_id"]]
