"""Files: three-step upload, info, delete and guarded private downloads."""

from __future__ import annotations

import math
import re
import secrets
import uuid
from collections.abc import AsyncIterable, AsyncIterator, Awaitable, Callable, Sequence
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any, Protocol

from ..core.types import RequestOpts
from ..errors import GabrielError
from ..markdown.attribution import AttributionOverride, RenderedAttribution
from ..markdown.chunker import DEFAULT_CHUNK_BUDGET, measure_markdown
from ..util.aio import AbortSignal
from ..util.validate import assert_channel_id, assert_file_id, assert_non_empty_string, assert_ts, is_ts
from .apis import FileInfo, to_file_info
from .hydrator import Hydrator

if TYPE_CHECKING:
    from ..core.core import GabrielCore

#: Bytes, text (a string is file content, never a path) or an async byte stream.
UploadContent = bytes | bytearray | memoryview | str | AsyncIterable[bytes]


class FileLikeRef(Protocol):
    @property
    def url_private(self) -> str: ...


#: A file ID, a private URL, or a :class:`FileRef` / :class:`FileInfo`.
FileLike = str | FileLikeRef

_NON_RETRYABLE_UPLOAD = frozenset(
    {
        "file_uploads_disabled",
        "file_uploads_except_images_disabled",
        "malware_detected",
        "files_upload_has_exceeded_limit",
        "blocked_file_type",
        "file_upload_size_restricted",
        "file_upload_quota_exceeded",
        "dlp_user_warning",
    }
)

_FILE_ID = re.compile(r"^F[A-Z0-9]+$")
_PATH_CHARS = re.compile(r"[\\/\0]")
_SIGNIN = re.compile(r"signin|login", re.IGNORECASE)
_UPLOAD_TIMEOUT = 10 * 60.0


def _s(v: Any) -> str | None:
    return v if isinstance(v, str) and len(v) > 0 else None


def _multipart_body(
    field: str, filename: str, mime: str, body: bytes | AsyncIterable[bytes]
) -> tuple[AsyncIterator[bytes], str]:
    boundary = f"----gabriel{secrets.token_hex(12)}"
    safe_name = re.sub(r'["\r\n]', "_", filename)
    safe_mime = re.sub(r"[\r\n]", "", mime)
    head = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="{field}"; filename="{safe_name}"\r\n'
        f"Content-Type: {safe_mime}\r\n\r\n"
    ).encode()
    tail = f"\r\n--{boundary}--\r\n".encode()

    async def stream() -> AsyncIterator[bytes]:
        yield head
        if isinstance(body, bytes):
            yield body
        else:
            async for chunk in body:
                yield chunk
        yield tail

    return stream(), f"multipart/form-data; boundary={boundary}"


#: Most files one message can carry, as in the Slack client.
MAX_FILES_PER_MESSAGE = 10
_DEFAULT_MESSAGE_TIMEOUT = 5.0


@dataclass(frozen=True)
class UploadFile:
    """One file of :meth:`FilesApi.upload_many`."""

    filename: str
    content: UploadContent
    #: Byte length; required to stream an async iterable without buffering it.
    size: int | None = None
    title: str | None = None
    mime_type: str | None = None


@dataclass(frozen=True)
class UploadManyResult:
    #: The uploaded files, in the order given.
    files: list[FileInfo]
    #: Set when the files were shared.
    channel: str | None = None
    #: ts of the message carrying the files (for ``chat.update`` / ``chat.delete``); ``None`` when
    #: Slack named it neither in the response nor in an echo within ``message_timeout``.
    ts: str | None = None


@dataclass
class FilesHooks:
    """What the client wires into :class:`FilesApi`."""

    #: Registers the share message's client_msg_id so its echo is recognized as this client's.
    note_client_msg_id: Callable[[str], None] = lambda _id: None
    #: Loop guard for writes made inside a handler (raises ``LOOP_DETECTED``).
    before_auto_write: Callable[[str, str | None], None] = lambda _c, _t: None
    #: The attribution a share message carries (``chat.preview_attribution``), or ``None``.
    attribution: Callable[[AttributionOverride | None, str, str | None], RenderedAttribution | None] = (
        lambda _o, _c, _t: None
    )
    #: ts of this client's echo carrying a client_msg_id, or ``None`` after the timeout (seconds).
    echo_ts: Callable[[str, float], Awaitable[str | None]] | None = None
    #: Records a ts this client wrote (origin detection, scoped edits).
    note_sent_ts: Callable[[str], None] = lambda _ts: None
    #: Records a thread this client wrote in, for recovery (spec §10.1 activity list).
    note_thread_activity: Callable[[str, str], None] = lambda _c, _t: None


def _share_ts_of(files: list[dict[str, Any]], channel: str) -> str | None:
    """ts of the message that shares these files in ``channel``, if the file objects carry it."""
    for f in files:
        shares = f.get("shares")
        if not isinstance(shares, dict):
            continue
        for kind in ("public", "private"):
            by_channel = shares.get(kind)
            entries = by_channel.get(channel) if isinstance(by_channel, dict) else None
            if not isinstance(entries, list):
                continue
            for entry in entries:
                ts = _s(entry.get("ts")) if isinstance(entry, dict) else None
                if ts and is_ts(ts):
                    return ts
    return None


def _check_filename(filename: Any) -> str:
    name = assert_non_empty_string(filename, "filename", 255)
    if _PATH_CHARS.search(name):
        raise GabrielError("INVALID_ARGUMENT", "filename must not contain path separators")
    return name


class FilesApi:
    def __init__(
        self,
        core: GabrielCore,
        h: Hydrator,
        hooks: FilesHooks | Callable[[str], None] | None = None,
        *,
        on_client_msg_id: Callable[[str], None] | None = None,
    ) -> None:
        self._core = core
        self._h = h
        # A bare callable (positional, or ``on_client_msg_id=``) is the earlier form of this
        # argument: it only registered the share message's client_msg_id.
        if isinstance(hooks, FilesHooks):
            self._hooks = hooks
        else:
            note = hooks or on_client_msg_id
            self._hooks = FilesHooks(note_client_msg_id=note) if note is not None else FilesHooks()

    async def upload(
        self,
        filename: str,
        content: UploadContent,
        *,
        size: int | None = None,
        title: str | None = None,
        mime_type: str | None = None,
        channel: str | None = None,
        thread_ts: str | None = None,
        intro_markdown: str | None = None,
    ) -> FileInfo:
        """Three-step upload: files.getUploadURL → POST bytes → files.completeUpload.

        Shares the file when ``channel`` is given. ``size`` (bytes) is required to stream an async
        iterable without buffering it; ``intro_markdown`` is a plain-text message posted with it
        (Markdown is not rendered; see :meth:`upload_many`).
        """
        filename = _check_filename(filename)
        channel = None if channel is None else assert_channel_id(channel)
        if thread_ts is not None:
            assert_ts(thread_ts, "thread_ts")
        file_id = await self._put_file(UploadFile(filename, content, size=size, mime_type=mime_type))
        blocks: list[Any] | None = None
        if intro_markdown:
            blocks = [
                {
                    "type": "rich_text",
                    "elements": [{"type": "rich_text_section", "elements": [{"type": "text", "text": intro_markdown}]}],
                }
            ]
        files, _ = await self._complete([{"id": file_id, "title": title or filename}], channel, thread_ts, blocks)
        if channel and thread_ts:
            self._hooks.note_thread_activity(channel, thread_ts)
        return to_file_info(files[0] if files else {"id": file_id, "name": filename})

    async def upload_many(
        self,
        files: Sequence[UploadFile],
        *,
        channel: str | None = None,
        thread_ts: str | None = None,
        markdown: str | None = None,
        attribution: AttributionOverride | None = None,
        message_timeout: float = _DEFAULT_MESSAGE_TIMEOUT,
    ) -> UploadManyResult:
        """Uploads several files and shares them in one message, with optional Markdown above them.

        This is what the Slack client sends when you attach files to a draft. ``markdown`` is
        formatted like ``chat.send`` (a ``markdown`` block) and must fit one message (longer text
        raises ``MSG_TOO_LONG`` before anything is uploaded); the attribution line is added as on
        ``chat.send`` (spec §9.1). Files are uploaded one by one; if one fails the call raises before
        anything is shared and the error names the file. ``message_timeout`` (seconds, 0 = do not
        wait) bounds the wait for this client's echo when the response does not name the message ts.
        """
        if not isinstance(files, Sequence) or isinstance(files, str) or not 1 <= len(files) <= MAX_FILES_PER_MESSAGE:
            raise GabrielError("INVALID_ARGUMENT", f"files.upload_many: pass 1 to {MAX_FILES_PER_MESSAGE} files")
        checked = []
        for f in files:
            if not isinstance(f, UploadFile):
                raise GabrielError("INVALID_ARGUMENT", "files.upload_many: every file must be an UploadFile")
            checked.append(replace(f, filename=_check_filename(f.filename)))
        channel = None if channel is None else assert_channel_id(channel)
        thread_ts = None if thread_ts is None else assert_ts(thread_ts, "thread_ts")
        if thread_ts and not channel:
            raise GabrielError("INVALID_ARGUMENT", "files.upload_many: `thread_ts` requires `channel`")
        if markdown is not None:
            if not channel:
                raise GabrielError("INVALID_ARGUMENT", "files.upload_many: `markdown` requires `channel`")
            if not isinstance(markdown, str) or not markdown.strip():
                raise GabrielError("INVALID_ARGUMENT", "files.upload_many: `markdown` must be a non-empty string")
        if not isinstance(message_timeout, int | float) or not math.isfinite(message_timeout) or message_timeout < 0:
            raise GabrielError("INVALID_ARGUMENT", "files.upload_many: `message_timeout` must be >= 0")

        blocks: list[Any] | None = None
        if channel:
            rendered = self._hooks.attribution(attribution, channel, thread_ts)
            if markdown is not None:
                budget = DEFAULT_CHUNK_BUDGET - (measure_markdown(rendered.text).effective if rendered else 0)
                size = measure_markdown(markdown).effective
                if size > budget:
                    raise GabrielError(
                        "MSG_TOO_LONG",
                        f"files.upload_many: `markdown` is {size} characters as Slack counts them; "
                        f"one message fits {budget}. Send long text with chat.send.",
                    )
            body: list[Any] = [{"type": "markdown", "text": markdown}] if markdown is not None else []
            if rendered is not None:
                blocks = [rendered.block, *body]
            elif body:
                blocks = body
            self._hooks.before_auto_write(channel, thread_ts)

        ids: list[str] = []
        for i, f in enumerate(checked):
            try:
                ids.append(await self._put_file(f))
            except GabrielError as err:
                raise GabrielError(
                    err.code,
                    f"file {i + 1} of {len(checked)} ({f.filename}): {err}",
                    raw_slack_error=err.raw_slack_error,
                    attempts=err.attempts,
                ) from err
        raw, client_msg_id = await self._complete(
            [{"id": ids[i], "title": f.title or f.filename} for i, f in enumerate(checked)], channel, thread_ts, blocks
        )
        by_id = {f.get("id"): f for f in raw}
        infos = [to_file_info(by_id.get(ids[i]) or {"id": ids[i], "name": f.filename}) for i, f in enumerate(checked)]
        if not channel:
            return UploadManyResult(files=infos)
        if thread_ts:
            self._hooks.note_thread_activity(channel, thread_ts)
        ts = _share_ts_of(raw, channel)
        if ts is None and message_timeout > 0 and self._hooks.echo_ts is not None:
            ts = await self._hooks.echo_ts(client_msg_id, float(message_timeout))
        if ts:
            self._hooks.note_sent_ts(ts)
        return UploadManyResult(files=infos, channel=channel, ts=ts)

    async def _put_file(self, file: UploadFile) -> str:
        """Steps 1 and 2 of an upload: reserves the file and posts its bytes. Returns the file ID."""
        filename = file.filename
        content = file.content
        body: bytes | AsyncIterable[bytes]
        if isinstance(content, str):
            body = content.encode("utf-8")
        elif isinstance(content, bytes | bytearray | memoryview):
            body = bytes(content)
        else:
            body = content
        if isinstance(body, bytes):
            length = len(body)
        elif isinstance(file.size, int) and file.size >= 0:
            length = file.size
        else:
            # Unknown length: the protocol needs it up front, so buffer the stream.
            body = b"".join([chunk async for chunk in body])
            length = len(body)

        step1 = await self._core.call_web_api(
            "files.getUploadURL", {"filename": filename, "length": length}, RequestOpts(reason="upload-queue")
        )
        file_id = _s(step1.get("file"))
        upload_url = _s(step1.get("upload_url"))
        if not file_id or not upload_url:
            raise GabrielError("SLACK_API_ERROR", "files.getUploadURL returned no upload URL")

        attempts = 3 if isinstance(body, bytes) else 1
        i = 0
        while True:
            stream, content_type = _multipart_body("file", filename, file.mime_type or "application/octet-stream", body)
            try:
                resp = await self._core.http.fetch_authenticated(
                    upload_url,
                    method="POST",
                    headers={"Content-Type": content_type},
                    content=stream,
                    timeout=_UPLOAD_TIMEOUT,
                    bearer=False,
                )
                await resp.aclose()
                if resp.is_success:
                    break
                err = GabrielError(
                    "SERVER_ERROR" if resp.status_code >= 500 else "SLACK_API_ERROR",
                    f"file upload failed (HTTP {resp.status_code})",
                )
                if resp.status_code < 500 or i + 1 >= attempts:
                    raise err
            except GabrielError as err:
                if err.code == "SLACK_API_ERROR" or i + 1 >= attempts:
                    raise
            i += 1
        return file_id

    async def _complete(
        self,
        files: list[dict[str, str]],
        channel: str | None,
        thread_ts: str | None,
        blocks: list[Any] | None,
    ) -> tuple[list[dict[str, Any]], str]:
        """Step 3: files.completeUpload, which shares the files in one message when ``channel`` is given."""
        client_msg_id = str(uuid.uuid4())
        self._hooks.note_client_msg_id(client_msg_id)
        try:
            fields: dict[str, Any] = {"files": files}
            if channel:
                fields["channel"] = channel
            if thread_ts:
                fields["thread_ts"] = thread_ts
            if blocks:
                fields["blocks"] = blocks
            fields["client_msg_id"] = client_msg_id
            res = await self._core.call_web_api(
                "files.completeUpload", fields, RequestOpts(reason="upload-queue", retry="none")
            )
            raw = res.get("files")
            return ([f for f in raw if isinstance(f, dict)] if isinstance(raw, list) else []), client_msg_id
        except GabrielError as err:
            raw_error = err.raw_slack_error
            if raw_error and raw_error in _NON_RETRYABLE_UPLOAD:
                raise GabrielError(
                    "PERMISSION_DENIED", f"upload rejected: {raw_error}", raw_slack_error=raw_error
                ) from err
            raise

    async def get_info(self, file_id: str) -> FileInfo:
        res = await self._core.call_web_api(
            "files.info", {"file": assert_file_id(file_id)}, RequestOpts(reason="fetching-a-file-object")
        )
        file = res.get("file")
        if not isinstance(file, dict):
            raise GabrielError("SLACK_API_ERROR", "files.info returned no file")
        return to_file_info(file)

    async def delete(self, file_id: str) -> None:
        await self._core.call_web_api(
            "files.delete", {"file": assert_file_id(file_id)}, RequestOpts(reason="delete-file")
        )

    async def download_stream(
        self, file: FileLike, *, max_bytes: int | None = None, signal: AbortSignal | None = None
    ) -> AsyncIterator[bytes]:
        """Streams a private file (cookie + bearer). Refuses sign-in pages; enforces ``max_bytes``."""
        expected_mime: str | None
        if isinstance(file, str):
            if _FILE_ID.match(file):
                info = await self.get_info(file)
                url, expected_mime = info.url_private, info.mime_type
            else:
                url, expected_mime = file, None
        else:
            url = file.url_private
            expected_mime = getattr(file, "mime_type", None)
        if not url:
            raise GabrielError("INVALID_ARGUMENT", "file has no private URL")
        resp = await self._core.http.fetch_authenticated(url, method="GET", signal=signal, stream=True)
        try:
            if resp.status_code == 404:
                raise GabrielError("SLACK_API_ERROR", "file not found", raw_slack_error="file_not_found")
            if not resp.is_success:
                raise GabrielError(
                    "SERVER_ERROR" if resp.status_code >= 500 else "PERMISSION_DENIED",
                    f"file download failed (HTTP {resp.status_code})",
                )
            ctype = resp.headers.get("content-type", "")
            redirected = len(resp.history) > 0
            if (
                "text/html" in ctype
                and expected_mime != "text/html"
                and (redirected or _SIGNIN.search(str(resp.url)) or expected_mime is not None)
            ):
                raise GabrielError(
                    "PERMISSION_DENIED",
                    "download returned an HTML sign-in page; the session cookie / token pair is not accepted",
                )
            declared = resp.headers.get("content-length")
            if max_bytes is not None and declared is not None and declared.isdigit() and int(declared) > max_bytes:
                raise GabrielError("FILE_TOO_LARGE", f"file is {declared} bytes (> max_bytes {max_bytes})")
        except BaseException:
            await resp.aclose()
            raise

        async def body() -> AsyncIterator[bytes]:
            seen = 0
            try:
                async for chunk in resp.aiter_bytes():
                    # The signal also cancels the body, like a fetch signal in the reference.
                    if signal is not None:
                        signal.throw_if_aborted()
                    seen += len(chunk)
                    if max_bytes is not None and seen > max_bytes:
                        raise GabrielError("FILE_TOO_LARGE", f"download exceeded max_bytes {max_bytes}")
                    yield chunk
            finally:
                await resp.aclose()

        return body()

    async def download_bytes(
        self, file: FileLike, *, max_bytes: int | None = None, signal: AbortSignal | None = None
    ) -> bytes:
        stream = await self.download_stream(file, max_bytes=max_bytes, signal=signal)
        return b"".join([chunk async for chunk in stream])
