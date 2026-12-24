"""Edits and deletions made while disconnected (spec/behavior.md §10.4)."""

from __future__ import annotations

import asyncio
import functools
import json
import math
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from ..core.types import RawWsFrame, RequestOpts
from ..state.store import StateStore
from ..util.logger import Logger
from ..util.validate import compare_ts, is_channel_id, is_ts
from .apis import batch_message_ids
from .recovery import ReadGate

if TYPE_CHECKING:
    from ..core.core import GabrielCore

#: Default and upper bound of ``RecoveryOptions.recent_messages_limit``.
DEFAULT_RECENT_MESSAGES = 200
MAX_RECENT_MESSAGES = 1_000


def normalize_recent_limit(value: object) -> int:
    """``recovery.recent_messages_limit`` → an integer in 0..1000; anything that is not a number → 200."""
    if isinstance(value, bool) or not isinstance(value, int | float) or math.isnan(value):
        return DEFAULT_RECENT_MESSAGES
    return int(min(MAX_RECENT_MESSAGES, max(0, value)))


@dataclass(slots=True)
class _RecentMessage:
    channel: str
    ts: str
    #: ``edited.ts`` of the content delivered last; None: never edited.
    edited_ts: str | None = None
    #: Opaque version Slack returned for the message; only ever sent back.
    version: str | None = None


def _edited_ts_of(msg: Mapping[str, Any]) -> str | None:
    edited = msg.get("edited")
    ts = edited.get("ts") if isinstance(edited, dict) else None
    return ts if is_ts(ts) else None


class RecentMessages:
    """The last messages delivered to the application.

    Lets a cold recovery find out which of them were edited or deleted while disconnected. Holds
    timestamps and versions, never content.
    """

    def __init__(self, store: StateStore, team_id: Callable[[], str], limit: int, logger: Logger) -> None:
        self._store = store
        self._team_id = team_id
        self._limit = limit
        self._logger = logger
        self._items: dict[str, _RecentMessage] = {}
        self._dirty = False
        self._flush_timer: asyncio.TimerHandle | None = None
        self._tasks: set[asyncio.Task[Any]] = set()

    def add(self, channel: str, msg: Mapping[str, Any]) -> None:
        """A ``message.created`` was delivered."""
        ts = msg.get("ts")
        if self._limit == 0 or not is_ts(ts):
            return
        self._put(_RecentMessage(channel, ts, _edited_ts_of(msg)))
        self._changed()

    def note_edit(self, channel: str, msg: Mapping[str, Any]) -> bool:
        """An edit was seen. False when it is not newer than the content already delivered."""
        item = self._items.get(f"{channel}:{msg.get('ts')}")
        edited_ts = _edited_ts_of(msg)
        if item is None or edited_ts is None:
            return False
        if item.edited_ts is not None and compare_ts(edited_ts, item.edited_ts) <= 0:
            return False
        item.edited_ts = edited_ts
        self._changed()
        return True

    def missed(self, channel: str, ts: str) -> None:
        """An edit or deletion seen earlier was dropped before delivery: the next recovery reports it."""
        if self._limit == 0:
            return
        self._put(_RecentMessage(channel, ts))
        self._changed()

    def note_version(self, channel: str, ts: str, version: object) -> None:
        item = self._items.get(f"{channel}:{ts}")
        if item is None or not isinstance(version, str) or item.version == version:
            return
        item.version = version
        self._changed()

    def remove(self, channel: str, ts: str) -> bool:
        if self._items.pop(f"{channel}:{ts}", None) is None:
            return False
        self._changed()
        return True

    def list(self) -> list[_RecentMessage]:
        return [*self._items.values()]

    async def load(self) -> None:
        if self._limit == 0:
            return
        raw = await self._store.get(self._key())
        if not raw:
            return
        try:
            for channel, ts, edited_ts, version in json.loads(raw):
                if is_channel_id(channel) and is_ts(ts):
                    self._put(
                        _RecentMessage(
                            channel,
                            ts,
                            edited_ts if is_ts(edited_ts) else None,
                            version if isinstance(version, str) else None,
                        )
                    )
        except (ValueError, TypeError):
            self._logger.warn({}, "ignoring corrupt recent-message list")

    async def flush(self) -> None:
        if self._flush_timer is not None:
            self._flush_timer.cancel()
            self._flush_timer = None
        if not self._dirty:
            return
        self._dirty = False
        rows = [[m.channel, m.ts, m.edited_ts, m.version] for m in self._items.values()]
        await self._store.set(self._key(), json.dumps(rows, separators=(",", ":")))

    def _key(self) -> str:
        return f"gabriel:recent:{self._team_id()}"

    def _put(self, item: _RecentMessage) -> None:
        key = f"{item.channel}:{item.ts}"
        self._items.pop(key, None)
        self._items[key] = item
        while len(self._items) > self._limit:
            del self._items[next(iter(self._items))]

    def _changed(self) -> None:
        self._dirty = True
        if self._flush_timer is not None:
            return

        async def flush() -> None:
            try:
                await self.flush()
            except Exception as err:
                self._logger.warn({"err": str(err)}, "recent-message flush failed")

        def fire() -> None:
            self._flush_timer = None
            task = asyncio.ensure_future(flush())
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)

        self._flush_timer = asyncio.get_running_loop().call_later(1.0, fire)


def _obj(value: object) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


async def recheck_recent(core: GabrielCore, recent: RecentMessages, gate: ReadGate, logger: Logger) -> list[RawWsFrame]:
    """Reads the recent messages again and returns what a gap hid.

    ``messages.list`` gets the versions known so far, so unchanged messages come back as a
    timestamp only; the rest becomes ``message_changed`` / ``message_deleted`` frames. A version
    also moves for reactions and replies, so only a newer ``edited.ts`` counts as an edit. Never
    raises: a failed call is logged and skipped.
    """
    known = recent.list()
    if not known:
        return []
    versions = {f"{m.channel}:{m.ts}": m.version or m.ts for m in known}
    wanted: dict[str, list[str]] = {}
    for m in known:
        wanted.setdefault(m.channel, []).append(m.ts)

    async def check(ids: dict[str, list[str]]) -> list[RawWsFrame]:
        frames: list[RawWsFrame] = []
        # One flat map per call, even across channels: nesting it by channel is ``invalid_arguments``.
        cached: dict[str, str] = {}
        for channel, tss in ids.items():
            for ts in tss:
                cached.setdefault(ts, versions[f"{channel}:{ts}"])
        try:
            res = await gate.run(
                functools.partial(
                    core.call_web_api,
                    "messages.list",
                    {
                        "message_ids": [{"channel": c, "timestamps": tss} for c, tss in ids.items()],
                        "org_wide_aware": True,
                        "cached_latest_updates": cached,
                    },
                    RequestOpts(reason="messages-ufm"),
                )
            )
        except Exception as err:
            logger.warn({"err": str(err)}, "messages.list failed; edits made while disconnected may be missed")
            return frames
        data = _obj(res.get("messages_data"))
        for channel, tss in ids.items():
            d = _obj(data.get(channel))
            messages, unchanged = d.get("messages"), d.get("unchanged_messages")
            # No lists for a channel: no longer readable, which says nothing about its messages.
            if not isinstance(messages, list) or not isinstance(unchanged, list):
                continue
            bodies = {m.get("ts"): m for m in messages if isinstance(m, dict)}
            updates = _obj(d.get("latest_updates"))
            for ts in tss:
                body = bodies.get(ts)
                if body is not None and body.get("subtype") != "tombstone":
                    recent.note_version(channel, ts, updates.get(ts))
                    if recent.note_edit(channel, body):
                        at = _edited_ts_of(body)
                        frames.append(
                            {
                                "type": "message",
                                "subtype": "message_changed",
                                "channel": channel,
                                "message": body,
                                "ts": at,
                                "event_ts": at,
                            }
                        )
                elif ts not in unchanged and recent.remove(channel, ts):
                    frames.append(
                        {
                            "type": "message",
                            "subtype": "message_deleted",
                            "channel": channel,
                            "deleted_ts": ts,
                            "hidden": True,
                        }
                    )
        return frames

    def at(f: RawWsFrame) -> str:
        return str(f.get("event_ts") or f.get("deleted_ts"))

    batches = await asyncio.gather(*(check(ids) for ids in batch_message_ids(wanted)))
    out: list[RawWsFrame] = [f for frames in batches for f in frames]
    out.sort(key=functools.cmp_to_key(lambda a, b: compare_ts(at(a), at(b))))
    return out
