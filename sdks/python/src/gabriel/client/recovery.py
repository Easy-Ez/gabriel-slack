"""Watermarks and gap recovery (spec/behavior.md §10)."""

from __future__ import annotations

import asyncio
import functools
import json
import math
import time
from collections.abc import Awaitable, Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal

from ..core.types import RawWsFrame, RequestOpts
from ..errors import GabrielError
from ..events.types import GapRange, GapThread
from ..state.store import StateStore
from ..util.logger import Logger
from ..util.validate import compare_ts, is_channel_id, is_ts, max_ts
from .apis import batch_message_ids

if TYPE_CHECKING:
    from ..core.core import GabrielCore
    from .apis import ChannelsApi


@dataclass(slots=True)
class _Lane:
    inflight: set[str] = field(default_factory=set)
    pinned: set[str] = field(default_factory=set)
    completed: set[str] = field(default_factory=set)
    wm: str | None = None
    dirty: bool = False


@dataclass(slots=True)
class _ActivityThread:
    channel: str
    thread_ts: str
    #: Last activity (write, subscription or reply received), epoch seconds.
    last_active_at: float


#: Default and bounds of ``RecoveryOptions.max_concurrent_reads`` (spec/behavior.md §10).
DEFAULT_RECOVERY_CONCURRENCY = 3
MAX_RECOVERY_CONCURRENCY = 16


def normalize_recovery_concurrency(value: object) -> int:
    """``max_concurrent_reads`` → an integer in 1..16; anything that is not a number → 3."""
    if isinstance(value, bool) or not isinstance(value, int | float) or math.isnan(value):
        return DEFAULT_RECOVERY_CONCURRENCY
    if math.isinf(value):
        return MAX_RECOVERY_CONCURRENCY if value > 0 else 1
    return min(MAX_RECOVERY_CONCURRENCY, max(1, math.floor(value)))


def normalize_max_age(value: object) -> float | None:
    """``watched_threads_max_age`` → a positive finite age in seconds, or None (no time limit)."""
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return float(value) if math.isfinite(value) and value > 0 else None


@dataclass(slots=True)
class ThreadWatermark:
    channel: str
    thread_ts: str
    wm: str


def _min_of(sets: Iterable[set[str]]) -> str | None:
    found: str | None = None
    for s in sets:
        for ts in s:
            if found is None or compare_ts(ts, found) < 0:
                found = ts
    return found


class WatermarkTracker:
    """Sliding low-watermarks.

    Advanced only by ``message.created``, held back by in-flight and overflow-pinned events,
    persisted with max-merge.
    """

    def __init__(
        self,
        store: StateStore,
        team_id: Callable[[], str],
        watched_threads_limit: int,
        logger: Logger,
        max_explicit_thread_watches: int = 500,
        *,
        watched_threads_max_age: float | None = None,
        now: Callable[[], float] = time.time,
    ) -> None:
        self._max_age = normalize_max_age(watched_threads_max_age)
        self._now = now
        self._store = store
        self._team_id = team_id
        self._watched_threads_limit = watched_threads_limit
        self._max_explicit = max_explicit_thread_watches
        self._logger = logger
        self._lanes: dict[str, _Lane] = {}
        # Activity list: threads this client wrote in or subscribed to (bounded LRU), with the
        # time of their last activity.
        self._watched_threads: dict[str, _ActivityThread] = {}
        # Explicit list: local-only ``threads.watch()``; never evicted by the LRU.
        self._explicit_threads: dict[str, tuple[str, str]] = {}
        # Thread watermark keys to delete from the store on the next flush.
        self._dropped_thread_marks: set[str] = set()
        self._flush_timer: asyncio.TimerHandle | None = None
        self._tasks: set[asyncio.Task[Any]] = set()

    def _lane(self, key: str) -> _Lane:
        lane = self._lanes.get(key)
        if lane is None:
            lane = self._lanes[key] = _Lane()
        return lane

    def _keys_for(self, channel: str, thread_ts: str | None, thread_only: bool = False) -> list[str]:
        """``thread_only``: replies fetched directly from a thread move only the thread's lane."""
        keys = [] if thread_only else [f"c:{channel}"]
        if thread_ts and self.is_thread_watched(channel, thread_ts):
            keys.append(f"t:{channel}:{thread_ts}")
        return keys

    def begin(self, channel: str, ts: str, thread_ts: str | None = None, thread_only: bool = False) -> None:
        for k in self._keys_for(channel, thread_ts, thread_only):
            self._lane(k).inflight.add(ts)
        if thread_ts:
            self._note_reply(channel, thread_ts, ts)

    def _note_reply(self, channel: str, thread_ts: str, ts: str) -> None:
        """A message of an activity-list thread arrived: its last activity becomes the message time."""
        entry = self._watched_threads.get(f"{channel}:{thread_ts}")
        if entry is None:
            return
        # Slack's clock may run ahead of ours: never later than now.
        at = min(self._now(), float(ts))
        if at > entry.last_active_at:
            entry.last_active_at = at

    def complete(self, channel: str, ts: str, thread_ts: str | None = None, thread_only: bool = False) -> None:
        for k in self._keys_for(channel, thread_ts, thread_only):
            lane = self._lane(k)
            lane.inflight.discard(ts)
            lane.completed.add(ts)
            self._advance(lane)
        self._schedule_flush()

    def pin(self, channel: str, ts: str, thread_ts: str | None = None, thread_only: bool = False) -> None:
        """Overflow: keeps the watermark below ``ts`` until a gap recovery re-delivers it."""
        for k in self._keys_for(channel, thread_ts, thread_only):
            lane = self._lane(k)
            lane.inflight.discard(ts)
            lane.pinned.add(ts)

    def unpin_all(self, channel: str) -> None:
        """Clears overflow pins of a channel and of its watched threads (after a recovery refetched them)."""
        for key, lane in self._lanes.items():
            if key != f"c:{channel}" and not key.startswith(f"t:{channel}:"):
                continue
            if not lane.pinned:
                continue
            lane.pinned.clear()
            self._advance(lane)

    def has_pinned(self) -> bool:
        return any(lane.pinned for lane in self._lanes.values())

    def _advance(self, lane: _Lane) -> None:
        min_pending = _min_of([lane.inflight, lane.pinned])
        best: str | None = None
        for ts in list(lane.completed):
            if min_pending is None or compare_ts(ts, min_pending) < 0:
                best = max_ts(best, ts)
                lane.completed.discard(ts)
        if best is not None and (lane.wm is None or compare_ts(best, lane.wm) > 0):
            lane.wm = best
            lane.dirty = True

    def channel_watermarks(self) -> dict[str, str]:
        out: dict[str, str] = {}
        for k, lane in self._lanes.items():
            if not k.startswith("c:"):
                continue
            # Pinned (dropped) events force recovery from just before the earliest drop.
            pinned_min = _min_of([lane.pinned])
            wm = lane.wm
            if wm is not None:
                out[k[2:]] = pinned_min if pinned_min is not None and compare_ts(pinned_min, wm) <= 0 else wm
        return out

    def thread_watermarks(self) -> list[ThreadWatermark]:
        self.expire_threads()
        out: list[ThreadWatermark] = []
        seen: set[str] = set()
        pairs = [
            *self._explicit_threads.items(),
            *((k, (t.channel, t.thread_ts)) for k, t in self._watched_threads.items()),
        ]
        for key, (channel, thread_ts) in pairs:
            if key in seen:
                continue
            seen.add(key)
            out.append(ThreadWatermark(channel, thread_ts, self.thread_watermark(channel, thread_ts)))
        return out

    def thread_watermark(self, channel: str, thread_ts: str) -> str:
        lane = self._lanes.get(f"t:{channel}:{thread_ts}")
        return (lane.wm if lane is not None else None) or thread_ts

    def expire_threads(self) -> None:
        """Removes activity-list threads idle for longer than ``watched_threads_max_age`` (§10.1).

        Their stored watermark goes too, unless the explicit list holds them.
        """
        if self._max_age is None:
            return
        cutoff = self._now() - self._max_age
        expired = [key for key, t in self._watched_threads.items() if t.last_active_at < cutoff]
        for key in expired:
            del self._watched_threads[key]
            self._drop_thread_lane(key)
        if expired:
            self._logger.debug({"expired": len(expired)}, "watched threads expired")
            self._schedule_flush()

    def watch_thread(self, channel: str, thread_ts: str) -> None:
        """Adds a thread to the bounded LRU of threads whose replies are recovered directly."""
        key = f"{channel}:{thread_ts}"
        self._watched_threads.pop(key, None)
        self._watched_threads[key] = _ActivityThread(channel, thread_ts, self._now())
        self.expire_threads()  # after the refresh: a thread written in again keeps its watermark
        while len(self._watched_threads) > self._watched_threads_limit:
            oldest = next(iter(self._watched_threads))
            del self._watched_threads[oldest]
            self._drop_thread_lane(oldest)
        self._schedule_flush()

    def unwatch_thread(self, channel: str, thread_ts: str) -> None:
        key = f"{channel}:{thread_ts}"
        self._watched_threads.pop(key, None)
        self._drop_thread_lane(key)
        self._schedule_flush()

    def watch_explicit(self, channel: str, thread_ts: str, after: str | None = None) -> None:
        """Adds a thread to the explicit (local-only) list.

        Its watermark becomes the newer of the current one and ``after`` (default: the root).
        Raises ``SUBSCRIPTION_CAP_EXCEEDED`` when a new thread exceeds the bound.
        """
        key = f"{channel}:{thread_ts}"
        if key not in self._explicit_threads and len(self._explicit_threads) >= self._max_explicit:
            raise GabrielError(
                "SUBSCRIPTION_CAP_EXCEEDED",
                f"explicit thread watches would reach {len(self._explicit_threads) + 1} (> {self._max_explicit})",
            )
        self._explicit_threads[key] = (channel, thread_ts)
        lane = self._lane(f"t:{key}")
        initial = max_ts(thread_ts, after) or thread_ts
        if lane.wm is None or compare_ts(initial, lane.wm) > 0:
            lane.wm = initial
            lane.dirty = True
        self._schedule_flush()

    def unwatch_explicit(self, channel: str, thread_ts: str) -> None:
        key = f"{channel}:{thread_ts}"
        if self._explicit_threads.pop(key, None) is None:
            return
        self._drop_thread_lane(key)
        self._schedule_flush()

    def explicit_watches(self) -> list[tuple[str, str, str]]:
        """``(channel, thread_ts, watermark)`` of every explicitly watched thread."""
        return [(c, t, self.thread_watermark(c, t)) for c, t in self._explicit_threads.values()]

    def is_explicitly_watched(self, channel: str, thread_ts: str) -> bool:
        return f"{channel}:{thread_ts}" in self._explicit_threads

    def is_thread_watched(self, channel: str, thread_ts: str) -> bool:
        key = f"{channel}:{thread_ts}"
        return key in self._watched_threads or key in self._explicit_threads

    def unpin_thread(self, channel: str, thread_ts: str) -> None:
        """Clears overflow pins of one thread lane after its replies were refetched."""
        lane = self._lanes.get(f"t:{channel}:{thread_ts}")
        if lane is None or not lane.pinned:
            return
        lane.pinned.clear()
        self._advance(lane)

    def _drop_thread_lane(self, key: str) -> None:
        """Forgets a thread's lane and stored watermark once neither list holds the thread."""
        if key in self._watched_threads or key in self._explicit_threads:
            return
        self._lanes.pop(f"t:{key}", None)
        self._dropped_thread_marks.add(key)

    async def load(self) -> None:
        prefix = f"gabriel:wm:{self._team_id()}:"
        for key in await self._store.keys(prefix):
            value = await self._store.get(key)
            if not value or not is_ts(value):
                continue
            lane = self._lane(key[len(prefix) :])
            lane.wm = max_ts(lane.wm, value)
        raw = await self._store.get(f"gabriel:threads:{self._team_id()}")
        if raw:
            try:
                loaded_at = self._now()
                for t in json.loads(raw):
                    channel, thread_ts = t.get("channel"), t.get("threadTs")
                    if not isinstance(channel, str) or not is_ts(thread_ts):
                        continue
                    # Lists written before 0.14 carry no time: count them as active when loaded.
                    # ``lastActiveAt`` is epoch milliseconds, as written by the Node SDK.
                    stamp = t.get("lastActiveAt")
                    valid = isinstance(stamp, int | float) and not isinstance(stamp, bool) and math.isfinite(stamp)
                    last = min(stamp / 1000, loaded_at) if valid else loaded_at
                    self._watched_threads[f"{channel}:{thread_ts}"] = _ActivityThread(channel, thread_ts, last)
            except (ValueError, AttributeError, TypeError):
                self._logger.warn({}, "ignoring corrupt watched-thread list")
        explicit = await self._store.get(f"gabriel:watches:{self._team_id()}")
        if explicit:
            try:
                for t in json.loads(explicit):
                    channel, thread_ts = t.get("channel"), t.get("threadTs")
                    if isinstance(channel, str) and is_ts(thread_ts):
                        self._explicit_threads[f"{channel}:{thread_ts}"] = (channel, thread_ts)
            except (ValueError, AttributeError, TypeError):
                self._logger.warn({}, "ignoring corrupt explicit thread-watch list")

    def _schedule_flush(self) -> None:
        if self._flush_timer is not None:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return

        def fire() -> None:
            self._flush_timer = None
            self._tasks.add(task := asyncio.ensure_future(self._flush_logged()))
            task.add_done_callback(self._tasks.discard)

        self._flush_timer = loop.call_later(1.0, fire)

    async def _flush_logged(self) -> None:
        try:
            await self.flush()
        except Exception as err:
            self._logger.warn({"err": str(err)}, "watermark flush failed")

    async def flush(self) -> None:
        if self._flush_timer is not None:
            self._flush_timer.cancel()
            self._flush_timer = None
        team = self._team_id()
        # Deletions first: a thread dropped and watched again starts from its new watermark.
        dropped = list(self._dropped_thread_marks)
        self._dropped_thread_marks.clear()
        await asyncio.gather(*(self._store.delete(f"gabriel:wm:{team}:t:{key}") for key in dropped))
        writes: list[Any] = []
        for k, lane in self._lanes.items():
            if not lane.dirty or lane.wm is None:
                continue
            lane.dirty = False
            writes.append(self._store.max_merge_ts(f"gabriel:wm:{team}:{k}", lane.wm))
        # Same JSON shape as the Node SDK so a shared state file stays readable by both.
        threads = [
            {"channel": t.channel, "threadTs": t.thread_ts, "lastActiveAt": math.floor(t.last_active_at * 1000)}
            for t in self._watched_threads.values()
        ]
        writes.append(self._store.set(f"gabriel:threads:{team}", json.dumps(threads, separators=(",", ":"))))
        explicit = [{"channel": c, "threadTs": t} for c, t in self._explicit_threads.values()]
        writes.append(self._store.set(f"gabriel:watches:{team}", json.dumps(explicit, separators=(",", ":"))))
        await asyncio.gather(*writes)


@dataclass(kw_only=True, slots=True)
class GapSummary:
    """A :class:`~gabriel.events.types.ConnectionGapEvent` without ``event_id`` and ``cause``."""

    recovered: bool = True
    recovered_count: int = 0
    channels_recovered: list[str] = field(default_factory=list)
    threads_recovered: list[GapThread] = field(default_factory=list)
    truncated: bool = False
    unrecovered: list[GapRange] = field(default_factory=list)
    from_ts: str | None = None
    to_ts: str | None = None


@dataclass(slots=True)
class RecoveryResult:
    frames: list[RawWsFrame]
    gap: GapSummary
    #: ``id()`` of frames read from extra threads: delivered once, never moving a watermark.
    untracked: set[int] = field(default_factory=set)


@dataclass(frozen=True, slots=True)
class ExtraThread:
    """A thread to read once during a blocking recovery: replies with ``ts > after``."""

    channel: str
    thread_ts: str
    after: str


@dataclass(frozen=True, slots=True)
class ExtraThreadsContext:
    """Passed to ``RecoveryOptions.extra_threads``."""

    cause: Literal["cold_resync", "overflow"]


#: Returns the extra threads of one recovery (``ExtraThread`` or mappings with the same keys).
ExtraThreadsProvider = Callable[
    [ExtraThreadsContext],
    Sequence[ExtraThread | Mapping[str, Any]] | Awaitable[Sequence[ExtraThread | Mapping[str, Any]]],
]


@dataclass(slots=True)
class ExtraThreadSelection:
    threads: list[ExtraThread]
    truncated: bool = False


def _as_extra_thread(item: object) -> ExtraThread | None:
    channel: object
    thread_ts: object
    after: object
    if isinstance(item, ExtraThread):
        channel, thread_ts, after = item.channel, item.thread_ts, item.after
    elif isinstance(item, Mapping):
        channel, thread_ts, after = item.get("channel"), item.get("thread_ts"), item.get("after")
    else:
        return None
    if not is_channel_id(channel) or not is_ts(thread_ts) or not is_ts(after):
        return None
    return ExtraThread(channel, thread_ts, after)


def select_extra_threads(raw: object, marks: WatermarkTracker, limit: int, logger: Logger) -> ExtraThreadSelection:
    """Validates what ``RecoveryOptions.extra_threads`` returned (spec/behavior.md §10.3).

    Drops malformed entries and threads already watched, merges duplicates (the older ``after``
    wins) and keeps at most ``limit``.
    """
    if raw is None:
        return ExtraThreadSelection([])
    if isinstance(raw, str | bytes | Mapping) or not isinstance(raw, Iterable):
        logger.warn({}, "recovery.extra_threads did not return a list; ignored")
        return ExtraThreadSelection([])
    by_key: dict[str, ExtraThread] = {}
    invalid = 0
    for item in raw:
        t = _as_extra_thread(item)
        if t is None:
            invalid += 1
            continue
        if marks.is_thread_watched(t.channel, t.thread_ts):
            continue  # recovered from its own watermark
        key = f"{t.channel}:{t.thread_ts}"
        prev = by_key.get(key)
        if prev is None or compare_ts(t.after, prev.after) < 0:
            by_key[key] = t
    if invalid:
        logger.warn({"invalid": invalid}, "recovery.extra_threads returned invalid entries; dropped")
    threads = list(by_key.values())
    limit = max(0, int(limit))
    if len(threads) <= limit:
        return ExtraThreadSelection(threads)
    logger.warn(
        {"requested": len(threads), "limit": limit}, "recovery.extra_threads exceeds max_extra_threads; truncated"
    )
    return ExtraThreadSelection(threads[:limit], truncated=True)


#: Runs a request once a slot is free; at most ``limit`` run at once, started in call order.
class ReadGate:
    def __init__(self, limit: int) -> None:
        self._sem = asyncio.Semaphore(limit)

    async def run(self, fn: Callable[[], Awaitable[Any]]) -> Any:
        async with self._sem:
            return await fn()


def _reason_of(err: BaseException) -> Literal["rate_limited", "api_error"]:
    return "rate_limited" if getattr(err, "code", None) == "RATE_LIMITED" else "api_error"


@dataclass(slots=True)
class ThreadFetchResult:
    """Replies newer than the watermark (root excluded) and why the fetch stopped early, if it did."""

    frames: list[RawWsFrame]
    failure: Literal["page_limit", "rate_limited", "api_error"] | None = None
    #: The failure is ``thread_not_found``: the root and every reply are deleted.
    thread_not_found: bool = False


async def fetch_thread_replies(
    core: GabrielCore, t: ThreadWatermark, max_pages: int, gate: ReadGate | None = None
) -> ThreadFetchResult:
    """``conversations.replies(oldest=wm, inclusive=false)``, bounded pages. Never raises."""
    frames: list[RawWsFrame] = []
    cursor: str | None = None
    pages = 0
    try:
        while True:
            fields: dict[str, Any] = {
                "channel": t.channel,
                "ts": t.thread_ts,
                "oldest": t.wm,
                "inclusive": False,
                "limit": 100,
                "include_tombstones": True,
            }
            if cursor:
                fields["cursor"] = cursor
            call = functools.partial(
                core.call_web_api, "conversations.replies", fields, RequestOpts(reason="history-api/fetchReplies")
            )
            res = await (gate.run(call) if gate else call())
            pages += 1
            for m in res.get("messages") or []:
                ts = m.get("ts") if isinstance(m, dict) else None
                if not isinstance(ts, str) or ts == t.thread_ts or compare_ts(ts, t.wm) <= 0:
                    continue
                frames.append({**m, "type": "message", "channel": t.channel})
            meta = res.get("response_metadata")
            next_cursor = meta.get("next_cursor") if isinstance(meta, dict) else None
            cursor = (next_cursor or None) if res.get("has_more") else None
            if cursor and pages >= max_pages:
                return ThreadFetchResult(frames, "page_limit")
            if not cursor:
                return ThreadFetchResult(frames)
    except Exception as err:
        return ThreadFetchResult(
            frames, _reason_of(err), thread_not_found=getattr(err, "raw_slack_error", None) == "thread_not_found"
        )


async def _recover_thread_replies(
    core: GabrielCore, t: ThreadWatermark, max_pages: int, gate: ReadGate
) -> ThreadFetchResult:
    """``fetch_thread_replies`` for gap recovery.

    A thread deleted as a whole has nothing (more) to recover, so it is not a failure
    (spec/behavior.md §10). Replies read before the error are kept.
    """
    res = await fetch_thread_replies(core, t, max_pages, gate)
    return ThreadFetchResult(res.frames) if res.thread_not_found else res


async def _latest_replies(
    core: GabrielCore, threads: Sequence[tuple[str, str]], gate: ReadGate, logger: Logger
) -> dict[str, str]:
    """The newest reply of each thread, read from its root with ``messages.list``.

    Batched (≤ 50 roots, ≤ 20 channels per call). A thread missing from the result (root not
    returned, no ``latest_reply``, failed call) has no signal and must be read. Never raises.
    """
    out: dict[str, str] = {}
    if not threads:
        return out
    wanted: dict[str, list[str]] = {}
    for channel, thread_ts in threads:
        wanted.setdefault(channel, []).append(thread_ts)

    async def check(ids: dict[str, list[str]]) -> None:
        try:
            call = functools.partial(
                core.call_web_api,
                "messages.list",
                {
                    "message_ids": [{"channel": c, "timestamps": tss} for c, tss in ids.items()],
                    "org_wide_aware": True,
                    "cached_latest_updates": "{}",
                },
                RequestOpts(reason="messages-ufm"),
            )
            res = await gate.run(call)
            data = res.get("messages_data")
            for channel, entry in (data if isinstance(data, dict) else {}).items():
                messages = entry.get("messages") if isinstance(entry, dict) else None
                for m in messages or []:
                    if not isinstance(m, dict):
                        continue
                    ts, latest = m.get("ts"), m.get("latest_reply")
                    if is_ts(ts) and m.get("thread_ts") == ts and is_ts(latest):
                        out[f"{channel}:{ts}"] = latest
        except Exception as err:
            logger.warn({"err": str(err)}, "messages.list failed; reading those threads without a latest-reply check")

    await asyncio.gather(*(check(ids) for ids in batch_message_ids(wanted)))
    return out


@dataclass(slots=True)
class _ChannelRead:
    frames: list[RawWsFrame]
    page_limit: bool = False
    failure: Literal["rate_limited", "api_error"] | None = None


async def _read_channel(channels: ChannelsApi, channel: str, wm: str, max_pages: int, gate: ReadGate) -> _ChannelRead:
    """``conversations.history(oldest=wm)`` of one channel; pages one after another. Never raises."""
    frames: list[RawWsFrame] = []
    cursor: str | None = None
    pages = 0
    try:
        while True:
            call = functools.partial(
                channels.raw_history, channel, oldest=wm, inclusive=False, limit=100, cursor=cursor
            )
            page = await gate.run(call)
            pages += 1
            for m in page.messages:
                ts = m.get("ts")
                if not isinstance(ts, str) or compare_ts(ts, wm) <= 0:
                    continue
                frames.append({**m, "type": "message", "channel": channel})
            cursor = page.next_cursor if page.has_more else None
            if cursor and pages >= max_pages:
                return _ChannelRead(frames, page_limit=True)
            if not cursor:
                return _ChannelRead(frames)
    except Exception as err:
        return _ChannelRead(frames, failure=_reason_of(err))


async def recover_gap(
    core: GabrielCore,
    channels: ChannelsApi,
    marks: WatermarkTracker,
    *,
    max_pages_per_channel: int,
    logger: Logger,
    extra_threads: ExtraThreadSelection | None = None,
    max_concurrent_reads: int = DEFAULT_RECOVERY_CONCURRENCY,
    gate: ReadGate | None = None,
) -> RecoveryResult:
    """Gap recovery.

    ``client.counts`` → per-channel ``conversations.history(oldest=wm)`` paged towards older
    messages, plus direct ``conversations.replies`` for watched threads (plain thread replies
    never appear in channel history) and extra threads. Threads whose root reports no reply newer
    than the watermark (``messages.list``) are not read. Every read goes through one pool of
    ``max_concurrent_reads`` slots (or ``gate``, shared with other reads); results are assembled in
    the order of a sequential recovery.
    """
    frames: list[RawWsFrame] = []
    untracked: set[int] = set()
    gap = GapSummary()
    wms = marks.channel_watermarks()
    watched = marks.thread_watermarks()
    tracked = bool(wms) or bool(watched)
    extra = extra_threads or ExtraThreadSelection([])
    if not tracked and not extra.threads:
        return RecoveryResult(frames, gap, untracked)
    gate = gate or ReadGate(normalize_recovery_concurrency(max_concurrent_reads))

    latest_by_channel: dict[str, str] = {}
    if tracked:
        try:
            counts = await gate.run(
                functools.partial(
                    core.call_web_api, "client.counts", {}, RequestOpts(reason="fetchClientCountsOnConnect")
                )
            )
            for group in ("channels", "mpims", "ims"):
                for c in counts.get(group) or []:
                    if isinstance(c, dict) and c.get("id") and is_ts(c.get("latest")):
                        latest_by_channel[c["id"]] = c["latest"]
        except Exception as err:
            logger.warn({"err": str(err)}, "client.counts failed; probing every tracked channel")
            latest_by_channel = {}

    def needs_read(channel: str, wm: str) -> bool:
        latest = latest_by_channel.get(channel)
        return not (latest_by_channel and (latest is None or compare_ts(latest, wm) <= 0))

    to_read = [(channel, wm) for channel, wm in wms.items() if needs_read(channel, wm)]
    latest_task = asyncio.ensure_future(
        _latest_replies(
            core,
            [(t.channel, t.thread_ts) for t in watched] + [(t.channel, t.thread_ts) for t in extra.threads],
            gate,
            logger,
        )
    )

    async def read_thread(t: ThreadWatermark) -> ThreadFetchResult:
        newest = (await latest_task).get(f"{t.channel}:{t.thread_ts}")
        if newest is not None and compare_ts(newest, t.wm) <= 0:
            return ThreadFetchResult([])  # nothing newer than the watermark
        return await _recover_thread_replies(core, t, max_pages_per_channel, gate)

    channel_results, thread_results, extra_results = await asyncio.gather(
        asyncio.gather(*(_read_channel(channels, c, wm, max_pages_per_channel, gate) for c, wm in to_read)),
        asyncio.gather(*(read_thread(t) for t in watched)),
        asyncio.gather(*(read_thread(ThreadWatermark(t.channel, t.thread_ts, t.after)) for t in extra.threads)),
    )

    min_from: str | None = None
    max_to: str | None = None
    for (channel, wm), read in zip(to_read, channel_results, strict=True):
        for f in read.frames:
            frames.append(f)
            max_to = max_ts(max_to, str(f.get("ts")))
        if read.failure:
            gap.unrecovered.append(GapRange(channel=channel, from_ts=wm, reason=read.failure))
            continue
        if read.page_limit:
            gap.truncated = True
            gap.unrecovered.append(GapRange(channel=channel, from_ts=wm, reason="page_limit"))
        if read.frames:
            gap.channels_recovered.append(channel)
        min_from = wm if min_from is None or compare_ts(wm, min_from) < 0 else min_from

    for t, res in zip(watched, thread_results, strict=True):
        frames.extend(res.frames)
        if res.frames and res.failure in (None, "page_limit"):
            gap.threads_recovered.append(GapThread(channel=t.channel, thread_ts=t.thread_ts))
        if res.failure:
            if res.failure == "page_limit":
                gap.truncated = True
            gap.unrecovered.append(GapRange(channel=t.channel, thread_ts=t.thread_ts, from_ts=t.wm, reason=res.failure))

    # Extra threads (read once, not watched) never move a watermark: replies the tracked ranges
    # already returned (e.g. broadcasts) are skipped, once every tracked read has finished.
    if extra.truncated:
        gap.truncated = True
    have = {f"{f.get('channel')}:{f.get('ts')}" for f in frames}
    for et, res in zip(extra.threads, extra_results, strict=True):
        for f in res.frames:
            key = f"{et.channel}:{f.get('ts')}"
            if key in have:
                continue
            have.add(key)
            untracked.add(id(f))
            frames.append(f)
        if res.frames and res.failure in (None, "page_limit"):
            gap.threads_recovered.append(GapThread(channel=et.channel, thread_ts=et.thread_ts))
        if res.failure:
            if res.failure == "page_limit":
                gap.truncated = True
            gap.unrecovered.append(
                GapRange(channel=et.channel, thread_ts=et.thread_ts, from_ts=et.after, reason=res.failure)
            )

    frames.sort(key=functools.cmp_to_key(lambda a, b: compare_ts(str(a.get("ts")), str(b.get("ts")))))
    gap.recovered_count = len(frames)
    gap.recovered = len(gap.unrecovered) == 0
    if min_from:
        gap.from_ts = min_from
    if max_to:
        gap.to_ts = max_to
    return RecoveryResult(frames, gap, untracked)
