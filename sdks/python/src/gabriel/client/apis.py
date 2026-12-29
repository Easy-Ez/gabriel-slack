"""Domain APIs: threads, search, reactions, users, channels, activity and files."""

from __future__ import annotations

import asyncio
import dataclasses
import re
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from functools import cmp_to_key
from typing import TYPE_CHECKING, Any, Generic, Literal, TypeVar, overload

from ..core.types import RequestOpts
from ..errors import GabrielError
from ..events.normalize import (
    NormalizeContext,
    attachment_entity_ids,
    extract_link_previews,
    extract_mentions,
    mention_reasons_of,
    render_message_markdown,
    to_file_refs,
)
from ..events.types import (
    ChannelRef,
    DndInfo,
    FileRef,
    LinkPreview,
    Mention,
    MentionReason,
    MessageAttribution,
    UserRef,
    UserStatus,
    UserTimezone,
    _Serializable,
)
from ..markdown.attribution import attribution_user_ids, parse_attribution, split_attribution
from ..markdown.chunker import _JS_WS
from ..util.lru import LruCache
from ..util.validate import (
    assert_channel_id,
    assert_non_empty_string,
    assert_ts,
    assert_user_id,
    compare_ts,
    is_ts,
    normalize_emoji,
)
from .hydrator import ChannelRecord, Hydrator, UserRecord, channel_ref, to_channel_record, to_user_record, user_ref

if TYPE_CHECKING:
    from ..core.core import GabrielCore

Obj = dict[str, Any]
T = TypeVar("T")


def _s(v: Any) -> str | None:
    return v if isinstance(v, str) and len(v) > 0 else None


def _o(v: Any) -> Obj:
    return v if isinstance(v, dict) else {}


#: Highlight delimiters used by search results.
_HIGHLIGHT = re.compile("[]")
_USER_MENTION = re.compile(r"<@([UW][A-Z0-9]+)")
_HUMAN_ID = re.compile(r"^[UW]")
_WHITESPACE_RUN = re.compile(f"[{_JS_WS}]+")


def strip_highlight(text: str) -> str:
    return _HIGHLIGHT.sub("", text)


async def _sender_of(h: Hydrator, msg: Obj) -> UserRef:
    bot = _o(msg.get("bot_profile"))
    id = _s(msg.get("user")) or _s(bot.get("user_id")) or _s(msg.get("bot_id")) or "unknown"
    bot_name = _s(bot.get("name"))
    if bot_name and not _s(msg.get("user")):
        return UserRef(id=id, name=bot_name, display_name=bot_name, is_bot=True)
    if not _HUMAN_ID.match(id):
        return UserRef(id=id, is_bot=True)
    try:
        rec = await h.users.load(id)
    except Exception:
        rec = None
    return user_ref(rec, id)


@dataclass(kw_only=True, slots=True)
class MessageReaction:
    """One emoji reaction on a message (spec §10.2)."""

    #: Emoji name without colons, e.g. ``eyes``; a skin-tone suffix (``wave::skin-tone-2``) is kept.
    emoji: str
    #: Total reported by Slack.
    count: int
    #: Who reacted, with resolved names. Slack may truncate the list: it can be shorter than ``count``.
    users: list[UserRef]


def _raw_reactions(msg: Obj) -> list[tuple[str, int, list[str]]]:
    """The well-formed entries of a raw message's ``reactions``, as (name, count, user IDs)."""
    entries = msg.get("reactions")
    out: list[tuple[str, int, list[str]]] = []
    for entry in entries if isinstance(entries, list) else []:
        name, count, users = (_o(entry).get(k) for k in ("name", "count", "users"))
        if not _s(name) or not isinstance(count, int) or isinstance(count, bool) or not isinstance(users, list):
            continue
        out.append((str(name), count, [u for u in users if _s(u)]))
    return out


@dataclass(slots=True)
class _Rendered:
    msg: Obj
    sender: UserRef
    markdown: str
    files: list[FileRef]
    attribution: MessageAttribution | None = None
    mentions: list[Mention] = field(default_factory=list)
    mention_reasons: list[MentionReason] = field(default_factory=list)
    link_previews: list[LinkPreview] = field(default_factory=list)
    reactions: list[MessageReaction] = field(default_factory=list)


async def _render_messages(h: Hydrator, messages: list[Obj]) -> list[_Rendered]:
    """Loads every user referenced by a list of messages, then renders Markdown."""
    ids: dict[str, None] = {}
    for m in messages:
        if _s(m.get("user")):
            ids[m["user"]] = None
        for mm in _USER_MENTION.finditer(_s(m.get("text")) or ""):
            ids[mm.group(1)] = None
        for uid in attribution_user_ids(m):
            ids[uid] = None
        for uid in attachment_entity_ids(m)[0]:
            ids[uid] = None
        for _, _, users in _raw_reactions(m):
            for uid in users:
                if _HUMAN_ID.match(uid):
                    ids[uid] = None
    await asyncio.gather(*(h.users.load(id) for id in ids), return_exceptions=True)

    ctx = NormalizeContext(self_user_id=h.self_user_id, is_my_subteam=h.subteam_membership)

    async def one(msg: Obj) -> _Rendered:
        mentions = extract_mentions(split_attribution(msg.get("blocks"))[1], _s(msg.get("text")))
        for m in mentions:
            lookup = (
                h.resolver.user_name
                if m.kind == "user"
                else h.resolver.usergroup_handle
                if m.kind == "usergroup"
                else None
            )
            name = lookup(m.id) if lookup else None
            if name:
                m.name = name
        return _Rendered(
            msg,
            await _sender_of(h, msg),
            render_message_markdown(msg, h.resolver),
            to_file_refs(msg.get("files")),
            parse_attribution(msg.get("blocks"), h.resolver),
            mentions,
            mention_reasons_of(mentions, ctx),
            extract_link_previews(msg, h.resolver),
            [
                MessageReaction(emoji=name, count=count, users=[user_ref(h.users.peek(id), id) for id in users])
                for name, count, users in _raw_reactions(msg)
            ],
        )

    return list(await asyncio.gather(*(one(m) for m in messages)))


# ---------------------------------------------------------------------------------------------
# threads


@dataclass(kw_only=True, slots=True)
class ThreadMessage:
    ts: str
    sender: UserRef
    #: What the sender wrote, as standard Markdown; link previews are in ``link_previews``.
    markdown: str
    files: list[FileRef]
    is_deleted: bool
    #: Link previews (unfurls) attached to the message (spec §6.5); empty when none.
    link_previews: list[LinkPreview] = field(default_factory=list)
    #: Self-declared agent attribution line, removed from ``markdown`` (spec §9.1). Unverified.
    attribution: MessageAttribution | None = None
    #: Users, user groups and broadcasts mentioned in the body.
    mentions: list[Mention] = field(default_factory=list)
    #: Why the message mentions me (same rules as ``message.created.mention_reasons``).
    mention_reasons: list[MentionReason] = field(default_factory=list)
    #: Emoji reactions (spec §10.2); empty when none.
    reactions: list[MessageReaction] = field(default_factory=list)


@dataclass(kw_only=True, slots=True)
class ThreadContext:
    channel: ChannelRef
    root_ts: str
    #: The root message, then the replies from oldest to newest.
    messages: list[ThreadMessage]
    participants: list[UserRef]
    #: Readable transcript with resolved names, ready to use as LLM input.
    formatted_transcript: str
    #: Whether the thread has replies older than the returned ones.
    has_more: bool = False


def _format_time(ts: str) -> str:
    d = datetime.fromtimestamp(int(ts.split(".")[0]), tz=UTC)
    return d.strftime("%Y-%m-%d %H:%M:%SZ")


def _preview_lines(p: LinkPreview) -> list[str]:
    link = f" <{p.url}>" if p.url else ""
    if p.forwarded is not None:
        author = p.forwarded.author
        who = _WHITESPACE_RUN.sub(" ", author.display_name or author.id or "") if author else ""
        lines = [f"  [forwarded message{f' from {who}' if who else ''}{link}]:"]
        if p.text:
            lines.extend(f"    {line}" for line in p.text.split("\n"))
        if p.forwarded.files:
            lines.append(f"    [files: {', '.join(f.name for f in p.forwarded.files)}]")
        return lines
    label = " — ".join(x for x in (p.service_name, _WHITESPACE_RUN.sub(" ", p.title) if p.title else None) if x)
    return [f"  [link preview, auto-generated: {label or 'untitled'}{link}]"]


def format_transcript(channel: ChannelRef, root_ts: str, messages: list[ThreadMessage]) -> str:
    where = f"direct message {channel.name or channel.id}" if channel.is_im else f"#{channel.name or channel.id}"
    lines = [f"Thread in {where} (root {root_ts}), {len(messages)} message(s):", ""]
    for m in messages:
        who = m.sender.display_name or m.sender.name or m.sender.id
        handle = f" (@{m.sender.handle})" if m.sender.handle else ""
        if m.is_deleted:
            body = "_(message deleted)_"
        else:
            body = m.markdown or ("" if m.files or any(p.forwarded for p in m.link_previews) else "_(empty)_")
        files = f"\n  [files: {', '.join(f.name for f in m.files)}]" if m.files else ""
        previews = [] if m.is_deleted else [line for p in m.link_previews for line in _preview_lines(p)]
        via = f" [attribution: {_WHITESPACE_RUN.sub(' ', m.attribution.text)}]" if m.attribution else ""
        lines.append(f"[{_format_time(m.ts)}] {who}{handle}{via}:")
        if body or m.files:
            lines.extend(f"  {line}" for line in body.split("\n"))
        if files:
            lines.append(files)
        lines.extend(previews)
        lines.append("")
    return "\n".join(lines).rstrip()


def _thread_root_of(page: list[Obj]) -> str | None:
    """Root timestamp of the thread a ``conversations.replies`` page belongs to."""
    return _s(page[0].get("thread_ts")) or _s(page[0].get("ts")) if page else None


@dataclass(kw_only=True, slots=True)
class ThreadWatchResult:
    """Result of :meth:`ThreadsApi.watch`."""

    #: Replies delivered as ``message.created`` (``delivery="backfill"``) by this call, duplicates excluded.
    recovered: int
    #: False when the fetch failed or hit the page limit; the thread stays watched and is retried later.
    complete: bool


@dataclass(kw_only=True, slots=True)
class WatchedThread:
    """An explicitly watched thread and its recovery watermark."""

    channel: str
    thread_ts: str
    watermark: str


@dataclass(kw_only=True, slots=True)
class ThreadWatchHooks:
    """Hooks into the client's recovery state (watermarks, local watch lists, backfill delivery)."""

    #: Activity list (LRU) used by subscribe() / unsubscribe().
    note_subscribed: Callable[[str, str], None]
    note_unsubscribed: Callable[[str, str], None]
    #: Explicit, local-only list.
    watch: Callable[[str, str, str | None], Awaitable[ThreadWatchResult]]
    unwatch: Callable[[str, str], None]
    watched: Callable[[], list[WatchedThread]]


class ThreadsApi:
    def __init__(self, core: GabrielCore, h: Hydrator, hooks: ThreadWatchHooks) -> None:
        self._core = core
        self._h = h
        self._hooks = hooks

    async def _page(
        self,
        channel: str,
        ts: str,
        limit: int,
        *,
        cursor: str | None = None,
        oldest: str | None = None,
        latest: str | None = None,
    ) -> Obj:
        fields: Obj = {
            "channel": channel,
            "ts": ts,
            "inclusive": latest is None,
            "limit": limit,
            "include_tombstones": True,
            "cached_latest_updates": "{}",
        }
        if cursor:
            fields["cursor"] = cursor
        if oldest:
            fields["oldest"] = oldest
        if latest:
            fields["latest"] = latest
        return await self._core.call_web_api(
            "conversations.replies", fields, RequestOpts(reason="history-api/fetchReplies")
        )

    async def get_context(
        self, channel: str, thread_ts: str, *, limit: int = 50, latest: str | None = None
    ) -> ThreadContext:
        """The root message and the newest ``limit`` replies, from oldest to newest.

        ``limit`` (at most 1000) does not count the root. ``thread_ts`` may be the root or any reply;
        the root is located automatically. ``latest`` keeps only replies older than that timestamp:
        pass the ``ts`` of the oldest reply you have to read further back while ``has_more`` is true.
        """
        channel = assert_channel_id(channel)
        ts = assert_ts(thread_ts, "thread_ts")
        latest = None if latest is None else assert_ts(latest, "latest")
        limit = min(max(1, limit), 1000)
        # Pages come newest first and each one repeats the root (spec §10.2).
        source = ts
        root_ts: str | None = None
        root: Obj | None = None
        replies: dict[str, Obj] = {}
        cursor: str | None = None
        while True:
            # One more than the replies still needed: the root may count towards the page limit.
            res = await self._page(channel, source, min(200, limit - len(replies) + 1), cursor=cursor, latest=latest)
            page = [m for m in res.get("messages") or [] if isinstance(m, dict)]
            if root_ts is None:
                root_ts = _thread_root_of(page) or ts
                if root_ts != source and all(m.get("ts") != root_ts for m in page):
                    source = root_ts
                    continue
            for raw_msg in page:
                msg_ts = _s(raw_msg.get("ts"))
                if msg_ts == root_ts:
                    root = root or raw_msg
                elif msg_ts:
                    replies[msg_ts] = raw_msg
            has_more = res.get("has_more") is True
            next_cursor = _s(_o(res.get("response_metadata")).get("next_cursor")) if has_more else None
            if not next_cursor or next_cursor == cursor or len(replies) >= limit:
                break
            cursor = next_cursor
        has_more = has_more or len(replies) > limit
        newest = sorted(replies, key=cmp_to_key(compare_ts))[-limit:]
        raw = [*([root] if root else []), *(replies[t] for t in newest)]
        for raw_msg in raw:
            if _s(raw_msg.get("ts")):
                self._h.record_thread_root(raw_msg["ts"], _s(raw_msg.get("thread_ts")))
        rendered = await _render_messages(self._h, raw)
        messages = [
            ThreadMessage(
                ts=_s(r.msg.get("ts")) or "",
                sender=r.sender,
                markdown=r.markdown,
                link_previews=r.link_previews,
                attribution=r.attribution,
                files=r.files,
                mentions=r.mentions,
                mention_reasons=r.mention_reasons,
                reactions=r.reactions,
                is_deleted=r.msg.get("subtype") == "tombstone" or r.msg.get("is_deleted") is True,
            )
            for r in rendered
        ]
        participants: dict[str, UserRef] = {}
        for m in messages:
            participants.setdefault(m.sender.id, m.sender)
        try:
            ch = await self._h.load_channel(channel)
        except Exception:
            ch = None
        ch_ref = channel_ref(ch, channel)
        if ch is not None and ch.im_user_id:
            im_name = self._h.resolver.channel_name(channel) if self._h.resolver.channel_name else None
            if im_name:
                ch_ref.name = im_name
        return ThreadContext(
            channel=ch_ref,
            root_ts=root_ts,
            messages=messages,
            participants=list(participants.values()),
            formatted_transcript=format_transcript(ch_ref, root_ts, messages),
            has_more=has_more,
        )

    async def iterate_replies(
        self, channel: str, thread_ts: str, *, page_size: int = 100, oldest: str | None = None
    ) -> AsyncIterator[ThreadMessage]:
        """Iterates the root (once) and every reply, page by page as Slack returns them.

        Replies go from oldest to newest within a page, but newer pages come first: a thread longer
        than ``page_size`` is not in chronological order overall.
        """
        channel = assert_channel_id(channel)
        ts = assert_ts(thread_ts, "thread_ts")
        page_size = min(max(1, page_size), 200)
        cursor: str | None = None
        root_ts: str | None = None
        root_seen = False
        while True:
            res = await self._page(channel, ts, page_size, cursor=cursor, oldest=oldest)
            page = [m for m in res.get("messages") or [] if isinstance(m, dict)]
            root_ts = root_ts or _thread_root_of(page)
            # Every page repeats the root (spec §10.2).
            fresh = [m for m in page if m.get("ts") != root_ts] if root_seen else page
            root_seen = root_seen or any(m.get("ts") == root_ts for m in page)
            for r in await _render_messages(self._h, fresh):
                yield ThreadMessage(
                    ts=_s(r.msg.get("ts")) or "",
                    sender=r.sender,
                    markdown=r.markdown,
                    link_previews=r.link_previews,
                    attribution=r.attribution,
                    files=r.files,
                    mentions=r.mentions,
                    mention_reasons=r.mention_reasons,
                    reactions=r.reactions,
                    is_deleted=r.msg.get("subtype") == "tombstone",
                )
            cursor = _s(_o(res.get("response_metadata")).get("next_cursor")) if res.get("has_more") else None
            if not cursor:
                return

    async def mark_read(self, channel: str, thread_ts: str, last_read_ts: str) -> None:
        await self._core.call_web_api(
            "subscriptions.thread.mark",
            {
                "channel": assert_channel_id(channel),
                "thread_ts": assert_ts(thread_ts, "thread_ts"),
                "ts": assert_ts(last_read_ts, "last_read_ts"),
                "read": 1,
            },
            RequestOpts(reason="marking-thread"),
        )

    async def subscribe(self, channel: str, thread_ts: str) -> None:
        """Subscribes the user to the thread **on Slack** (``subscriptions.thread.add``).

        The thread appears in the user's Threads view and notifies them; it is also added to the
        bounded activity list whose replies are recovered after reconnects. For a local-only watch
        that changes nothing on Slack, use :meth:`watch`.
        """
        channel = assert_channel_id(channel)
        thread_ts = assert_ts(thread_ts, "thread_ts")
        await self._core.call_web_api(
            "subscriptions.thread.add",
            {"channel": channel, "thread_ts": thread_ts},
            RequestOpts(reason="thread-subscribe"),
        )
        self._hooks.note_subscribed(channel, thread_ts)

    async def unsubscribe(self, channel: str, thread_ts: str) -> None:
        """Unsubscribes the user **on Slack** (``subscriptions.thread.remove``). Does not affect :meth:`watch`."""
        channel = assert_channel_id(channel)
        thread_ts = assert_ts(thread_ts, "thread_ts")
        await self._core.call_web_api(
            "subscriptions.thread.remove",
            {"channel": channel, "thread_ts": thread_ts},
            RequestOpts(reason="thread-unsubscribe"),
        )
        self._hooks.note_unsubscribed(channel, thread_ts)

    async def watch(self, channel: str, thread_ts: str, *, after: str | None = None) -> ThreadWatchResult:
        """Watches a thread **locally only** (spec/behavior.md §10.1).

        Its replies are recovered after reconnects and restarts (persisted in the state store)
        without writing anything to Slack: no ``subscriptions.*``, no mark, no message.

        The thread's watermark becomes the newer of its current one and ``after`` (default
        ``thread_ts``). Replies after the watermark are fetched right away and delivered as
        ``message.created`` with ``delivery="backfill"``, de-duplicated against realtime events; the
        call returns once their handlers have finished (from inside a handler: once they are
        queued). Fetch failures return ``complete=False`` and are retried by the next recovery.
        Raises only for invalid arguments (``INVALID_ARGUMENT``), a client that is not running
        (``INVALID_STATE``) or more than ``max_explicit_thread_watches`` threads
        (``SUBSCRIPTION_CAP_EXCEEDED``).
        """
        channel = assert_channel_id(channel)
        thread_ts = assert_ts(thread_ts, "thread_ts")
        after_ts = None if after is None else assert_ts(after, "after")
        return await self._hooks.watch(channel, thread_ts, after_ts)

    def unwatch(self, channel: str, thread_ts: str) -> None:
        """Stops a local :meth:`watch`. Calls nothing on Slack; idempotent."""
        self._hooks.unwatch(assert_channel_id(channel), assert_ts(thread_ts, "thread_ts"))

    def watched(self) -> list[WatchedThread]:
        """Threads watched with :meth:`watch`, with their current recovery watermarks."""
        return self._hooks.watched()


# ---------------------------------------------------------------------------------------------
# files


@dataclass(kw_only=True, slots=True)
class FileInfo(FileRef):
    created_ts: str | None = None
    shared_in: list[str] | None = None


def to_file_info(raw: Obj) -> FileInfo:
    refs = to_file_refs([raw])
    if refs:
        ref = refs[0]
        info = FileInfo(
            id=ref.id,
            name=ref.name,
            title=ref.title,
            mime_type=ref.mime_type,
            size=ref.size,
            url_private=ref.url_private,
            permalink=ref.permalink,
        )
    else:
        info = FileInfo(id=str(raw.get("id") or ""), name="", mime_type="application/octet-stream", url_private="")
    created = raw.get("created")
    if isinstance(created, int | float) and not isinstance(created, bool):
        info.created_ts = str(int(created)) if float(created).is_integer() else str(created)
    shared = [
        x
        for v in (raw.get("channels"), raw.get("groups"), raw.get("ims"))
        if isinstance(v, list)
        for x in v
        if isinstance(x, str)
    ]
    if shared:
        info.shared_in = shared
    return info


# FilesApi lives in files.py (it needs the authenticated HTTP transport).

# ---------------------------------------------------------------------------------------------
# search

SearchSort = Literal["timestamp", "score"]


@dataclass(kw_only=True, slots=True)
class SearchPage(Generic[T]):
    items: list[T]
    page: int
    has_more: bool
    total_count: int | None = None


@dataclass(kw_only=True, slots=True)
class SearchMessageHit:
    ts: str
    channel: ChannelRef
    sender: UserRef
    #: What the sender wrote, as standard Markdown; link previews are in ``link_previews``.
    markdown: str
    #: Link previews (unfurls) attached to the message (spec §6.5); empty when none.
    link_previews: list[LinkPreview] = field(default_factory=list)
    thread_ts: str | None = None
    permalink: str | None = None
    #: Self-declared agent attribution line, removed from ``markdown`` (spec §9.1). Unverified.
    attribution: MessageAttribution | None = None
    files: list[FileRef] = field(default_factory=list)
    mentions: list[Mention] = field(default_factory=list)
    mention_reasons: list[MentionReason] = field(default_factory=list)


@dataclass(slots=True)
class _ModuleResult:
    items: list[Obj]
    page: int
    has_more: bool
    total: int | None = None


class SearchApi:
    def __init__(self, core: GabrielCore, h: Hydrator) -> None:
        self._core = core
        self._h = h

    async def _module(self, module: str, query: str, count: int, page: int, sort: SearchSort) -> _ModuleResult:
        q = assert_non_empty_string(query, "query", 1000)
        page = max(1, int(page))
        count = min(100, max(1, int(count)))
        res = await self._core.call_web_api(
            f"search.modules.{module}",
            {
                "module": module,
                "query": q,
                "page": page,
                "count": count,
                "sort": sort,
                "sort_dir": "desc",
                "extracts": 1,
                "highlight": 1,
                "max_extract_len": 200,
                "extra_message_data": 1,
                "no_user_profile": 1,
                "include_files_shares": 1,
                "search_context": f"desktop_{module}_tab",
            },
            RequestOpts(reason="search-api/fetchSearchModule"),
        )
        p = _o(res.get("pagination"))
        items = [i for i in res.get("items") or [] if isinstance(i, dict)]
        page_count = p.get("page_count")
        has_more = page < page_count if isinstance(page_count, int) else len(items) >= count
        total = p.get("total_count")
        return _ModuleResult(items, page, has_more, total if isinstance(total, int) else None)

    async def messages(
        self, query: str, *, count: int = 20, page: int = 1, sort: SearchSort = "timestamp"
    ) -> SearchPage[SearchMessageHit]:
        r = await self._module("messages", query, count, page, sort)
        flat: list[tuple[Obj, Obj]] = []
        for item in r.items:
            channel = _o(item.get("channel"))
            msgs = item["messages"] if isinstance(item.get("messages"), list) else [item]
            for m in msgs:
                if isinstance(m, dict):
                    flat.append((m, channel if channel else _o(m.get("channel"))))
        # Hits do not expose reactions, so do not look up who reacted.
        rendered = await _render_messages(
            self._h,
            [{**m, "text": strip_highlight(_s(m.get("text")) or ""), "reactions": None} for m, _ in flat],
        )
        hits: list[SearchMessageHit] = []
        for (_, ch), r2 in zip(flat, rendered, strict=True):
            ts = _s(r2.msg.get("ts"))
            if not ts:
                continue
            ch_name = _s(ch.get("name"))
            hit = SearchMessageHit(
                ts=ts,
                channel=ChannelRef(
                    id=_s(ch.get("id")) or "",
                    name=strip_highlight(ch_name) if ch_name else None,
                    is_private=ch["is_private"] if isinstance(ch.get("is_private"), bool) else None,
                    is_im=ch["is_im"] if isinstance(ch.get("is_im"), bool) else None,
                    is_mpim=ch["is_mpim"] if isinstance(ch.get("is_mpim"), bool) else None,
                ),
                sender=r2.sender,
                markdown=strip_highlight(r2.markdown),
                link_previews=r2.link_previews,
                attribution=r2.attribution,
                files=r2.files,
                mentions=r2.mentions,
                mention_reasons=r2.mention_reasons,
                thread_ts=_s(r2.msg.get("thread_ts")),
                permalink=_s(r2.msg.get("permalink")),
            )
            hits.append(hit)
        return SearchPage(items=hits, page=r.page, has_more=r.has_more, total_count=r.total)

    async def files(
        self, query: str, *, count: int = 20, page: int = 1, sort: SearchSort = "timestamp"
    ) -> SearchPage[FileInfo]:
        r = await self._module("files", query, count, page, sort)
        items: list[FileInfo] = []
        for it in r.items:
            info = to_file_info(it)
            info.name = strip_highlight(info.name)
            if info.title:
                info.title = strip_highlight(info.title)
            items.append(info)
        return SearchPage(items=items, page=r.page, has_more=r.has_more, total_count=r.total)

    async def channels(
        self, query: str, *, count: int = 20, page: int = 1, sort: SearchSort = "timestamp"
    ) -> SearchPage[ChannelRef]:
        r = await self._module("channels", query, count, page, sort)
        items: list[ChannelRef] = []
        for c in r.items:
            ref = ChannelRef(id=_s(c.get("id")) or "")
            if _s(c.get("name")):
                ref.name = strip_highlight(c["name"])
            if isinstance(c.get("is_private"), bool):
                ref.is_private = c["is_private"]
            if isinstance(c.get("is_mpim"), bool):
                ref.is_mpim = c["is_mpim"]
            items.append(ref)
        return SearchPage(items=items, page=r.page, has_more=r.has_more, total_count=r.total)

    async def people(
        self, query: str, *, count: int = 20, page: int = 1, sort: SearchSort = "timestamp"
    ) -> SearchPage[UserRef]:
        r = await self._module("people", query, count, page, sort)
        team_id = self._core.session.team_id
        items = [
            user_ref(
                to_user_record({**u, "name": strip_highlight(_s(u.get("name")) or "") or None}, team_id),
                _s(u.get("id")) or "",
            )
            for u in r.items
        ]
        return SearchPage(items=items, page=r.page, has_more=r.has_more, total_count=r.total)

    async def iterate_messages(
        self, query: str, *, count: int = 20, sort: SearchSort = "timestamp", max_pages: int = 50
    ) -> AsyncIterator[SearchMessageHit]:
        """Paged iterator de-duplicated by ts. Search pagination is not a snapshot: results may shift."""
        seen: set[str] = set()
        for page in range(1, max_pages + 1):
            res = await self.messages(query, count=count, page=page, sort=sort)
            for hit in res.items:
                key = f"{hit.channel.id}:{hit.ts}"
                if key in seen:
                    continue
                seen.add(key)
                yield hit
            if not res.has_more:
                return

    async def iterate_files(
        self, query: str, *, count: int = 20, sort: SearchSort = "timestamp", max_pages: int = 50
    ) -> AsyncIterator[FileInfo]:
        seen: set[str] = set()
        for page in range(1, max_pages + 1):
            res = await self.files(query, count=count, page=page, sort=sort)
            for f in res.items:
                if f.id in seen:
                    continue
                seen.add(f.id)
                yield f
            if not res.has_more:
                return


# ---------------------------------------------------------------------------------------------
# reactions


class ReactionsApi:
    def __init__(self, core: GabrielCore) -> None:
        self._core = core

    async def add(self, channel: str, ts: str, emoji: str) -> None:
        """Idempotent: ``already_reacted`` is treated as success."""
        await self._call("reactions.add", channel, ts, emoji, "already_reacted")

    async def remove(self, channel: str, ts: str, emoji: str) -> None:
        """Idempotent: ``no_reaction`` is treated as success."""
        await self._call("reactions.remove", channel, ts, emoji, "no_reaction")

    async def _call(self, method: str, channel: str, ts: str, emoji: str, benign: str) -> None:
        try:
            await self._core.call_web_api(
                method,
                {"channel": assert_channel_id(channel), "timestamp": assert_ts(ts), "name": normalize_emoji(emoji)},
                RequestOpts(reason="changeReactionFromUserAction"),
            )
        except GabrielError as err:
            if err.raw_slack_error == benign:
                return
            raise


# ---------------------------------------------------------------------------------------------
# users & channels


@dataclass(kw_only=True, slots=True)
class UserInfo(UserRef):
    """Everything the cached ``users/info`` record says about a user (spec §7.2)."""

    status: UserStatus
    real_name: str | None = None
    first_name: str | None = None
    last_name: str | None = None
    email: str | None = None
    title: str | None = None
    phone: str | None = None
    timezone: UserTimezone | None = None
    avatar_url: str | None = None
    #: The user's workspace.
    team_id: str | None = None
    is_app_user: bool = False
    is_admin: bool = False
    #: Owner or primary owner of the workspace.
    is_owner: bool = False
    #: Multi- or single-channel guest.
    is_guest: bool = False
    #: The account was deactivated (Slack shows "You are viewing the archives of a deactivated account").
    is_deactivated: bool = False


@dataclass(kw_only=True, slots=True)
class ProfileField(_Serializable):
    """A custom profile field with a value, labelled by the workspace field definitions."""

    #: Field ID (``Xf…``).
    id: str
    #: Label shown in Slack; the ID when the definition is unknown.
    label: str
    #: Slack field type: ``text``, ``user``, ``date``, ``link``, ``options_list``, …
    type: str
    value: str
    alt: str | None = None
    #: Hidden from the profile in the Slack UI (typically synced from an identity provider).
    is_hidden: bool | None = None


@dataclass(kw_only=True, slots=True)
class UserProfile(_Serializable):
    """Custom profile fields of a user, loaded on demand (spec §7.2)."""

    user_id: str
    fields: list[ProfileField]
    #: Value of the field labelled "Team".
    team: str | None = None
    #: Value of the field labelled "Department".
    department: str | None = None
    #: The manager field as stored (a user ID, an email or a name); ``users.get_manager()`` resolves it.
    manager_field: ProfileField | None = None


@dataclass(kw_only=True, slots=True)
class _FieldDef:
    id: str
    label: str
    type: str
    is_hidden: bool
    field_name: str | None = None


_FIELD_DEFS_TTL = 60 * 60.0
_PROFILE_TTL = 5 * 60.0
_USER_ID_VALUE = re.compile(r"^[UW][A-Z0-9]{2,30}$")
#: In free text, only a mention or an ID-shaped token (8+ characters with a digit) counts as a user ID.
_USER_MENTION_VALUE = re.compile(r"^<@([UW][A-Z0-9]{2,30})(?:\|[^>]*)?>$")
_TEXT_USER_ID_VALUE = re.compile(r"^[UW](?=[A-Z0-9]*\d)[A-Z0-9]{7,30}$")
_EMAIL_VALUE = re.compile(r"^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$")


def _label_key(label: str) -> str:
    return label.strip().rstrip("*").strip().lower()


def _pick_field(fields: list[ProfileField], pred: Callable[[ProfileField], bool]) -> ProfileField | None:
    """First field matching ``pred``; visible fields win over hidden ones."""
    return next((f for f in fields if pred(f) and not f.is_hidden), None) or next((f for f in fields if pred(f)), None)


def _user_info(rec: UserRecord) -> UserInfo:
    ref = user_ref(rec, rec.id)
    return UserInfo(
        id=rec.id,
        name=ref.name,
        display_name=ref.display_name,
        handle=ref.handle,
        is_bot=rec.is_bot is True,
        is_external=rec.is_external is True,
        status=rec.status,
        real_name=rec.real_name,
        first_name=rec.first_name,
        last_name=rec.last_name,
        email=rec.email,
        title=rec.title,
        phone=rec.phone,
        timezone=dataclasses.replace(rec.timezone) if rec.timezone else None,
        avatar_url=rec.avatar_url,
        team_id=rec.team_id,
        is_app_user=rec.is_app_user is True,
        is_admin=rec.is_admin is True,
        is_owner=rec.is_owner is True,
        is_guest=rec.is_guest is True,
        is_deactivated=rec.deleted is True,
    )


@dataclass(kw_only=True, slots=True)
class UsergroupRef(_Serializable):
    """An active user group (``@handle``). A message mentions it with ``<!subteam^{id}>``."""

    #: ``S…``
    id: str
    #: Without the leading ``@``.
    handle: str
    name: str | None = None
    #: Whether I belong to the group. ``None`` when the membership is unknown.
    is_member: bool | None = None


class UsergroupsApi:
    def __init__(self, h: Hydrator) -> None:
        self._h = h

    async def list(self) -> list[UsergroupRef]:
        """Every active user group.

        Answered from memory once the list was read (the preload does it at start) and kept current
        by events; raises when the list cannot be read.
        """
        await self._h.load_usergroups()
        return [
            UsergroupRef(id=g.id, handle=g.handle, name=g.name, is_member=self._h.subteam_membership(g.id))
            for g in self._h.active_usergroups()
        ]


class UsersApi:
    def __init__(self, h: Hydrator, core: GabrielCore, search: SearchApi) -> None:
        self._h = h
        self._core = core
        self._search = search
        self._field_defs: tuple[float, asyncio.Task[list[_FieldDef] | None]] | None = None
        self._profiles: LruCache[str, UserProfile] = LruCache(2_000, _PROFILE_TTL)
        self._profile_inflight: dict[str, asyncio.Task[UserProfile]] = {}

    @overload
    async def resolve(self, ids: str) -> UserRef | None: ...
    @overload
    async def resolve(self, ids: list[str]) -> list[UserRef | None]: ...
    async def resolve(self, ids: str | list[str]) -> UserRef | list[UserRef | None] | None:
        if isinstance(ids, list):
            checked = [assert_user_id(id) for id in ids]
            recs = await self._h.users.load_many(checked)
            return [user_ref(r, checked[i]) if r is not None else None for i, r in enumerate(recs)]
        id = assert_user_id(ids)
        rec = await self._h.users.load(id)
        return user_ref(rec, id) if rec is not None else None

    @overload
    async def get_info(self, ids: str) -> UserInfo | None: ...
    @overload
    async def get_info(self, ids: list[str]) -> list[UserInfo | None]: ...
    async def get_info(self, ids: str | list[str]) -> UserInfo | list[UserInfo | None] | None:
        """Details from the cached ``users/info`` record, including ``is_deactivated``, ``email`` and ``title``."""
        if isinstance(ids, list):
            recs = await self._h.users.load_many([assert_user_id(id) for id in ids])
            return [_user_info(r) if r is not None else None for r in recs]
        rec = await self._h.users.load(assert_user_id(ids))
        return _user_info(rec) if rec is not None else None

    async def get_profile(self, id: str) -> UserProfile:
        """Custom profile fields (Team, Department, Manager, …): one ``users.profile.get`` call, cached five minutes."""
        user_id = assert_user_id(id)
        cached = self._profiles.get(user_id)
        if cached is not None:
            return cached
        task = self._profile_inflight.get(user_id)
        if task is None:
            task = asyncio.ensure_future(self._load_profile(user_id))
            self._profile_inflight[user_id] = task
            task.add_done_callback(lambda _t: self._profile_inflight.pop(user_id, None))
        profile = await asyncio.shield(task)
        self._profiles.set(user_id, profile)
        return profile

    async def get_manager(self, id: str) -> UserInfo | None:
        """The manager named in the user's profile, loaded only when asked for.

        ``None`` when the profile has no manager field or its value (a user ID or an email) does not
        resolve to exactly one user.
        """
        field_ = (await self.get_profile(id)).manager_field
        if field_ is None:
            return None
        manager_id = await self._resolve_user_value(field_.value, field_.type == "user")
        if manager_id is None:
            return None
        return await self.get_info(manager_id)

    @overload
    async def get_dnd(self, ids: str) -> DndInfo: ...
    @overload
    async def get_dnd(self, ids: list[str]) -> dict[str, DndInfo]: ...
    async def get_dnd(self, ids: str | list[str]) -> DndInfo | dict[str, DndInfo]:
        if isinstance(ids, list):
            return await self._h.fetch_dnd([assert_user_id(id) for id in ids])
        id = assert_user_id(ids)
        found = await self._h.fetch_dnd([id])
        return found.get(id) or DndInfo(enabled=False, next_start_ts=0, next_end_ts=0)

    async def _load_profile(self, user_id: str) -> UserProfile:
        res, defs = await asyncio.gather(
            self._core.call_web_api("users.profile.get", {"user": user_id}, RequestOpts(reason="users/getProfile")),
            self._load_field_defs(),
        )
        raw = _o(_o(res.get("profile")).get("fields"))
        by_id = {d.id: d for d in defs or []}
        order = {d.id: i for i, d in enumerate(defs or [])}
        fields: list[ProfileField] = []
        for fid, v in raw.items():
            value = _s(_o(v).get("value"))
            if not value:
                continue
            d = by_id.get(fid)
            fields.append(
                ProfileField(
                    id=fid,
                    label=d.label if d else fid,
                    type=d.type if d else "text",
                    value=value,
                    alt=_s(_o(v).get("alt")),
                    is_hidden=d.is_hidden if d else None,
                )
            )
        fields.sort(key=lambda f: order.get(f.id, len(order)))

        def labelled(*labels: str) -> Callable[[ProfileField], bool]:
            return lambda f: _label_key(f.label) in labels

        def is_user_manager(f: ProfileField) -> bool:
            d = by_id.get(f.id)
            return f.type == "user" and (
                _label_key(f.label) == "manager" or (d is not None and d.field_name == "managerId")
            )

        team = _pick_field(fields, labelled("team"))
        department = _pick_field(fields, labelled("department"))
        manager = _pick_field(fields, is_user_manager) or _pick_field(fields, labelled("manager", "reports to"))
        return UserProfile(
            user_id=user_id,
            fields=fields,
            team=team.value if team else None,
            department=department.value if department else None,
            manager_field=manager,
        )

    def _load_field_defs(self) -> Awaitable[list[_FieldDef] | None]:
        """Workspace profile field definitions, shared by every lookup for an hour; ``None`` when unavailable."""
        now = time.monotonic()
        if self._field_defs is not None and now - self._field_defs[0] < _FIELD_DEFS_TTL:
            return asyncio.shield(self._field_defs[1])

        async def fetch() -> list[_FieldDef] | None:
            try:
                r = await self._core.call_web_api("team.profile.get", {}, RequestOpts(reason="users/getProfile"))
            except Exception:
                # Retry on the next lookup rather than keeping the failure for an hour.
                if self._field_defs is not None and self._field_defs[1] is task:
                    self._field_defs = None
                return None
            raw = _o(r.get("profile")).get("fields")
            defs: list[_FieldDef] = []
            for x in raw if isinstance(raw, list) else []:
                f = _o(x)
                fid = _s(f.get("id"))
                if not fid:
                    continue
                defs.append(
                    _FieldDef(
                        id=fid,
                        label=_s(f.get("label")) or fid,
                        type=_s(f.get("type")) or "text",
                        is_hidden=f.get("is_hidden") is True,
                        field_name=_s(f.get("field_name")),
                    )
                )
            return defs

        task = asyncio.ensure_future(fetch())
        self._field_defs = (now, task)
        return asyncio.shield(task)

    async def _resolve_user_value(self, value: str, is_user_field: bool) -> str | None:
        """A user ID, or an email that matches exactly one person search hit."""
        first = value.split(",")[0].strip()
        mention = _USER_MENTION_VALUE.match(first)
        if mention:
            return mention.group(1)
        if (_USER_ID_VALUE if is_user_field else _TEXT_USER_ID_VALUE).match(first):
            return first
        if not _EMAIL_VALUE.match(first):
            return None
        hits = await self._search.people(first, count=5)
        ids = [u.id for u in hits.items if u.id]
        if not ids:
            return None
        recs = await self._h.users.load_many(ids)
        exact = [r for r in recs if r is not None and r.email is not None and r.email.lower() == first.lower()]
        return exact[0].id if len(exact) == 1 else None


@dataclass(kw_only=True, slots=True)
class HistoryThread:
    root_ts: str
    reply_count: int
    latest_reply_ts: str | None = None


@dataclass(kw_only=True, slots=True)
class HistoryMessage:
    ts: str
    sender: UserRef
    #: What the sender wrote, as standard Markdown; link previews are in ``link_previews``.
    markdown: str
    files: list[FileRef]
    thread: HistoryThread | None
    #: Link previews (unfurls) attached to the message (spec §6.5); empty when none.
    link_previews: list[LinkPreview] = field(default_factory=list)
    #: Self-declared agent attribution line, removed from ``markdown`` (spec §9.1). Unverified.
    attribution: MessageAttribution | None = None
    #: Users, user groups and broadcasts mentioned in the body.
    mentions: list[Mention] = field(default_factory=list)
    #: Why the message mentions me (same rules as ``message.created.mention_reasons``).
    mention_reasons: list[MentionReason] = field(default_factory=list)
    #: Emoji reactions (spec §10.2); empty when none.
    reactions: list[MessageReaction] = field(default_factory=list)
    #: Raw message subtype (``channel_join``, ``bot_message``, ``thread_broadcast``, …) if any.
    subtype: str | None = None
    is_deleted: bool = False


@dataclass(kw_only=True, slots=True)
class DirectConversation:
    """A 1:1 direct message or a group direct message I am in."""

    #: ``is_im`` / ``is_mpim`` are set; a 1:1 DM is named ``@peer`` when the peer resolves.
    channel: ChannelRef
    #: Timestamp of the newest message, when Slack reports one.
    latest_ts: str | None = None
    #: Whether the conversation is open in my sidebar.
    is_open: bool | None = None
    #: The other person in a 1:1 DM.
    peer: UserRef | None = None


@dataclass(kw_only=True, slots=True)
class DirectPage:
    items: list[DirectConversation]
    next_cursor: str | None = None


@dataclass(kw_only=True, slots=True)
class HistoryPage:
    messages: list[HistoryMessage]
    has_more: bool
    next_cursor: str | None = None


@dataclass(kw_only=True, slots=True)
class RawHistoryPage:
    messages: list[Obj] = field(default_factory=list)
    has_more: bool = False
    next_cursor: str | None = None


class ChannelsApi:
    def __init__(self, core: GabrielCore, h: Hydrator) -> None:
        self._core = core
        self._h = h

    async def _resolve_one(self, id: str) -> ChannelRef | None:
        rec = await self._h.load_channel(assert_channel_id(id))
        if rec is None:
            return None
        ref = channel_ref(rec, id)
        if rec.is_im and rec.im_user_id:
            try:
                await self._h.users.load(rec.im_user_id)
            except Exception:
                pass
            name = self._h.resolver.channel_name(id) if self._h.resolver.channel_name else None
            if name:
                ref.name = name
        return ref

    @overload
    async def resolve(self, ids: str) -> ChannelRef | None: ...
    @overload
    async def resolve(self, ids: list[str]) -> list[ChannelRef | None]: ...
    async def resolve(self, ids: str | list[str]) -> ChannelRef | list[ChannelRef | None] | None:
        if isinstance(ids, list):
            return list(await asyncio.gather(*(self._resolve_one(id) for id in ids)))
        return await self._resolve_one(ids)

    async def get_history(
        self,
        channel: str,
        *,
        limit: int = 50,
        oldest: str | None = None,
        latest: str | None = None,
        cursor: str | None = None,
        inclusive: bool = False,
    ) -> HistoryPage:
        """Channel history (main timeline + broadcast replies; plain thread replies are not included)."""
        res = await self.raw_history(
            channel, limit=limit, oldest=oldest, latest=latest, cursor=cursor, inclusive=inclusive
        )
        rendered = await _render_messages(self._h, res.messages)
        messages = [_to_history_message(r) for r in rendered]
        return HistoryPage(messages=messages, has_more=res.has_more, next_cursor=res.next_cursor)

    async def list_direct(
        self, *, limit: int = 50, cursor: str | None = None, include_closed: bool = True
    ) -> DirectPage:
        """One page of my direct conversations (1:1 and group), as the DMs view lists them.

        Read-only: does not open, close or mark any conversation.
        """
        fields: Obj = {
            "count": min(250, max(1, int(limit))),
            "include_closed": include_closed,
            "include_channel": True,
            "exclude_bots": False,
        }
        if cursor:
            fields["cursor"] = assert_non_empty_string(cursor, "cursor", 2000)
        res = await self._core.call_web_api("client.dms", fields, RequestOpts(reason="dms-tab-populate"))
        seen: set[str] = set()
        rows: list[tuple[ChannelRecord, str | None, bool | None]] = []
        for key in ("dms", "ims", "mpims"):
            for entry in res.get(key) or []:
                if not isinstance(entry, dict):
                    continue
                raw = _o(entry.get("channel"))
                id = _s(raw.get("id")) or _s(entry.get("id"))
                if not id or id in seen:
                    continue
                seen.add(id)
                rec = to_channel_record({**raw, "id": id})
                if rec.is_im is None and rec.is_mpim is None:
                    rec.is_im = id.startswith("D")
                self._h.prime_channel(rec)
                latest = _s(entry.get("latest")) or _s(_o(entry.get("message")).get("ts"))
                is_open = raw.get("is_open")
                rows.append((rec, latest if is_ts(latest) else None, is_open if isinstance(is_open, bool) else None))
        peers = list(dict.fromkeys(rec.im_user_id for rec, _, _ in rows if rec.im_user_id))
        await asyncio.gather(*(self._h.users.load(id) for id in peers), return_exceptions=True)
        items: list[DirectConversation] = []
        for rec, latest_ts, is_open in rows:
            ref = channel_ref(rec, rec.id)
            if rec.im_user_id and self._h.resolver.channel_name:
                name = self._h.resolver.channel_name(rec.id)
                if name:
                    ref.name = name
            items.append(
                DirectConversation(
                    channel=ref,
                    latest_ts=latest_ts,
                    is_open=is_open,
                    peer=user_ref(self._h.users.peek(rec.im_user_id), rec.im_user_id) if rec.im_user_id else None,
                )
            )
        return DirectPage(items=items, next_cursor=_s(_o(res.get("response_metadata")).get("next_cursor")))

    async def iterate_direct(
        self,
        *,
        active_since: str | None = None,
        include_closed: bool = True,
        page_size: int = 50,
        max_pages: int = 50,
    ) -> AsyncIterator[DirectConversation]:
        """Iterates my direct conversations. ``active_since`` skips those whose newest message is older (or unknown)."""
        if active_since is not None:
            assert_ts(active_since, "active_since")
        seen: set[str] = set()
        cursor: str | None = None
        for _ in range(max_pages):
            res = await self.list_direct(limit=page_size, cursor=cursor, include_closed=include_closed)
            for item in res.items:
                if item.channel.id in seen:
                    continue
                seen.add(item.channel.id)
                if active_since is not None and (not item.latest_ts or compare_ts(item.latest_ts, active_since) < 0):
                    continue
                yield item
            if not res.next_cursor or res.next_cursor == cursor:
                return
            cursor = res.next_cursor

    async def get_messages(self, channel: str, timestamps: list[str]) -> list[HistoryMessage]:
        """Fetches specific messages of one conversation by timestamp (top-level messages and
        thread replies alike). Messages that no longer exist are left out; order follows
        ``timestamps``."""
        channel = assert_channel_id(channel)
        wanted = [assert_ts(ts, "timestamps") for ts in timestamps]
        found = (await _fetch_messages(self._core, self._h, {channel: wanted})).get(channel, {})
        return [found[ts] for ts in dict.fromkeys(wanted) if ts in found]

    async def raw_history(
        self,
        channel: str,
        *,
        limit: int = 50,
        oldest: str | None = None,
        latest: str | None = None,
        cursor: str | None = None,
        inclusive: bool = False,
    ) -> RawHistoryPage:
        """Raw ``conversations.history`` page (used by gap recovery)."""
        channel = assert_channel_id(channel)
        if oldest is not None:
            assert_ts(oldest, "oldest")
        if latest is not None:
            assert_ts(latest, "latest")
        fields: Obj = {
            "channel": channel,
            "limit": min(200, max(1, limit)),
            "inclusive": inclusive,
            "include_pin_count": False,
            "no_user_profile": True,
            "include_free_team_extra_messages": True,
            "include_date_joined": False,
            "cached_latest_updates": "{}",
        }
        if oldest:
            fields["oldest"] = oldest
        if latest:
            fields["latest"] = latest
        if cursor:
            fields["cursor"] = cursor
        res = await self._core.call_web_api(
            "conversations.history", fields, RequestOpts(reason="history-api/fetchHistory")
        )
        return RawHistoryPage(
            messages=[m for m in res.get("messages") or [] if isinstance(m, dict)],
            has_more=res.get("has_more") is True,
            next_cursor=_s(_o(res.get("response_metadata")).get("next_cursor")),
        )

    async def iterate_history(
        self, channel: str, *, oldest: str | None = None, page_size: int = 100
    ) -> AsyncIterator[HistoryMessage]:
        """Iterates history newest → oldest. The upper bound is pinned on the first page."""
        cursor: str | None = None
        latest: str | None = None
        while True:
            page = await self.raw_history(channel, limit=page_size, oldest=oldest, latest=latest, cursor=cursor)
            if latest is None:
                first = page.messages[0] if page.messages else None
                first_ts = first.get("ts") if first is not None else None
                latest = first_ts if is_ts(first_ts) else None
                if latest:
                    cursor = page.next_cursor
            else:
                cursor = page.next_cursor
            for r in await _render_messages(self._h, page.messages):
                yield _to_history_message(r)
            if not page.has_more or not cursor:
                return


def _to_history_message(r: _Rendered) -> HistoryMessage:
    msg = r.msg
    reply_count = msg.get("reply_count")
    thread_ts = _s(msg.get("thread_ts"))
    return HistoryMessage(
        ts=_s(msg.get("ts")) or "",
        sender=r.sender,
        markdown=r.markdown,
        link_previews=r.link_previews,
        attribution=r.attribution,
        files=r.files,
        mentions=r.mentions,
        mention_reasons=r.mention_reasons,
        reactions=r.reactions,
        subtype=_s(msg.get("subtype")),
        is_deleted=msg.get("subtype") == "tombstone" or msg.get("is_deleted") is True,
        thread=HistoryThread(
            root_ts=thread_ts,
            reply_count=reply_count if isinstance(reply_count, int) else 0,
            latest_reply_ts=_s(msg.get("latest_reply")),
        )
        if thread_ts
        else None,
    )


_MESSAGES_LIST_MAX_MESSAGES = 50
#: ``messages.list`` rejects more channels per call with ``too_many_channels``.
_MESSAGES_LIST_MAX_CHANNELS = 20


def batch_message_ids(wanted: dict[str, list[str]]) -> list[dict[str, list[str]]]:
    """Splits (channel → timestamps) into ``messages.list`` calls: ≤ 50 messages, ≤ 20 channels each."""
    batches: list[dict[str, list[str]]] = []
    size = 0
    for channel, tss in wanted.items():
        for ts in dict.fromkeys(tss):
            full = size >= _MESSAGES_LIST_MAX_MESSAGES
            if not batches or full or (channel not in batches[-1] and len(batches[-1]) >= _MESSAGES_LIST_MAX_CHANNELS):
                batches.append({})
                size = 0
            batches[-1].setdefault(channel, []).append(ts)
            size += 1
    return batches


async def _fetch_messages(
    core: GabrielCore, h: Hydrator, wanted: dict[str, list[str]]
) -> dict[str, dict[str, HistoryMessage]]:
    """``messages.list``: full messages for (channel, ts) pairs, keyed by channel then ts."""
    out: dict[str, dict[str, HistoryMessage]] = {}
    for ids in batch_message_ids(wanted):
        res = await core.call_web_api(
            "messages.list",
            {
                "message_ids": [{"channel": c, "timestamps": tss} for c, tss in ids.items()],
                "org_wide_aware": True,
                "cached_latest_updates": "{}",
            },
            RequestOpts(reason="messages-ufm"),
        )
        for channel, data in _o(res.get("messages_data")).items():
            raw = [m for m in _o(data).get("messages") or [] if isinstance(m, dict) and is_ts(m.get("ts"))]
            for m in raw:
                h.record_thread_root(m["ts"], _s(m.get("thread_ts")))
            bucket = out.setdefault(channel, {})
            for r in await _render_messages(h, raw):
                bucket[r.msg["ts"]] = _to_history_message(r)
    return out


# ---------------------------------------------------------------------------------------------
# activity

_ACTIVITY_TYPE = re.compile(r"^[a-z][a-z0-9_]{0,60}$")


@dataclass(kw_only=True, slots=True)
class ActivityItem:
    #: Stable key of the feed entry.
    key: str
    #: Entry kind. Mentions: ``at_user``, ``at_user_group``, ``at_channel``, ``at_everyone``,
    #: ``keyword``; also ``dm``, ``thread_v2``, ``message_reaction`` and others.
    type: str
    #: When the entry entered the feed.
    feed_ts: str
    is_unread: bool
    #: Conversation of the message the entry points at, when it points at one.
    channel: ChannelRef | None = None
    ts: str | None = None
    thread_ts: str | None = None
    #: The message itself (absent when it was deleted, is not readable, or ``include_messages`` is false).
    message: HistoryMessage | None = None


@dataclass(kw_only=True, slots=True)
class ActivityPage:
    items: list[ActivityItem]
    next_cursor: str | None = None


def _activity_target(item: Obj) -> tuple[str, str, str | None] | None:
    payload = _o(_o(item.get("bundle_info")).get("payload"))
    thread = _o(payload.get("thread_entry"))
    channel_id = _s(thread.get("channel_id"))
    if channel_id and is_ts(thread.get("latest_ts")):
        thread_ts = thread.get("thread_ts")
        return channel_id, thread["latest_ts"], thread_ts if is_ts(thread_ts) else None
    for m in (
        _o(item.get("message")),
        _o(payload.get("message")),
        _o(_o(payload.get("dm_entry")).get("latest_message")),
    ):
        channel = _s(m.get("channel"))
        if channel and is_ts(m.get("ts")):
            thread_ts = m.get("thread_ts")
            return channel, m["ts"], thread_ts if is_ts(thread_ts) else None
    return None


class ActivityApi:
    """The Activity feed (mentions, DMs, thread replies, reactions). Reading it does not mark anything read."""

    def __init__(self, core: GabrielCore, h: Hydrator) -> None:
        self._core = core
        self._h = h

    async def list(
        self,
        types: Sequence[str],
        *,
        limit: int = 20,
        cursor: str | None = None,
        unread_only: bool = False,
        include_messages: bool = True,
    ) -> ActivityPage:
        """One page of the feed, newest first. ``types`` selects the entry kinds, e.g.
        ``["at_user"]`` for messages that name me."""
        if isinstance(types, str) or not types:
            raise GabrielError("INVALID_ARGUMENT", "types must list at least one activity type")
        for t in types:
            if not isinstance(t, str) or not _ACTIVITY_TYPE.match(t):
                raise GabrielError("INVALID_ARGUMENT", "invalid activity type")
        fields: Obj = {
            "limit": min(50, max(1, int(limit))),
            "types": ",".join(dict.fromkeys(types)),
            "mode": "chrono_unreads" if unread_only else "chrono_reads_and_unreads",
        }
        if unread_only:
            fields["unread_only"] = True
        if cursor:
            fields["cursor"] = assert_non_empty_string(cursor, "cursor", 2000)
        res = await self._core.call_web_api("activity.feed", fields, RequestOpts(reason="fetchActivityFeed"))
        entries: list[tuple[ActivityItem, tuple[str, str, str | None] | None]] = []
        for raw in res.get("items") or []:
            if not isinstance(raw, dict):
                continue
            item = _o(raw.get("item"))
            type_ = _s(item.get("type"))
            feed_ts = _s(raw.get("feed_ts"))
            if not type_ or not feed_ts:
                continue
            entry = ActivityItem(
                key=_s(raw.get("key")) or f"{type_}:{feed_ts}",
                type=type_,
                feed_ts=feed_ts,
                is_unread=raw.get("is_unread") is True,
            )
            entries.append((entry, _activity_target(item)))
        wanted: dict[str, list[str]] = {}
        for _, target in entries:
            if target:
                wanted.setdefault(target[0], []).append(target[1])

        async def no_messages() -> dict[str, dict[str, HistoryMessage]]:
            return {}

        messages, _ = await asyncio.gather(
            _fetch_messages(self._core, self._h, wanted) if include_messages else no_messages(),
            asyncio.gather(*(self._h.load_channel(id) for id in wanted), return_exceptions=True),
        )
        peers = [rec.im_user_id for id in wanted if (rec := self._h.peek_channel(id)) and rec.im_user_id]
        await asyncio.gather(*(self._h.users.load(id) for id in peers), return_exceptions=True)
        for entry, target in entries:
            if not target:
                continue
            channel, ts, thread_ts = target
            rec = self._h.peek_channel(channel)
            ref = channel_ref(rec, channel)
            if rec and rec.im_user_id and self._h.resolver.channel_name:
                name = self._h.resolver.channel_name(channel)
                if name:
                    ref.name = name
            message = messages.get(channel, {}).get(ts)
            entry.channel = ref
            entry.ts = ts
            entry.thread_ts = thread_ts or (message.thread.root_ts if message and message.thread else None)
            entry.message = message
        return ActivityPage(
            items=[e for e, _ in entries],
            next_cursor=_s(_o(res.get("response_metadata")).get("next_cursor")),
        )

    async def iterate(
        self,
        types: Sequence[str],
        *,
        since: str | None = None,
        unread_only: bool = False,
        page_size: int = 20,
        max_pages: int = 100,
        include_messages: bool = True,
    ) -> AsyncIterator[ActivityItem]:
        """Iterates the feed newest → oldest, de-duplicated by key; stops at the first entry older than ``since``."""
        if since is not None:
            assert_ts(since, "since")
        seen: set[str] = set()
        cursor: str | None = None
        for _ in range(max_pages):
            res = await self.list(
                types, limit=page_size, cursor=cursor, unread_only=unread_only, include_messages=include_messages
            )
            for item in res.items:
                if since is not None and compare_ts(item.feed_ts, since) < 0:
                    return
                if item.key in seen:
                    continue
                seen.add(item.key)
                yield item
            if not res.next_cursor or res.next_cursor == cursor:
                return
            cursor = res.next_cursor
