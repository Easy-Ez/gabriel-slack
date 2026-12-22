"""Entity resolution cache shared by event hydration and the users/channels APIs."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from ..core.types import RequestOpts
from ..events.types import ChannelRef, DndInfo, ReactionEvent, UserRef, UserStatus, UserTimezone
from ..markdown.blocks_to_markdown import EntityResolver
from ..util.aio import chunk
from ..util.logger import Logger
from ..util.lru import LruCache
from .loader import BatchLoader

if TYPE_CHECKING:
    from ..core.core import GabrielCore
    from ..events.normalize import Draft

Obj = dict[str, Any]


def _s(v: Any) -> str | None:
    return v if isinstance(v, str) and len(v) > 0 else None


def _o(v: Any) -> Obj:
    return v if isinstance(v, dict) else {}


def _num(v: Any) -> int | float | None:
    return v if isinstance(v, int | float) and not isinstance(v, bool) else None


@dataclass(kw_only=True, slots=True)
class UserRecord(UserRef):
    """Cached user record (superset of the public :class:`UserRef`)."""

    status: UserStatus
    real_name: str | None = None
    team_id: str | None = None
    deleted: bool | None = None
    first_name: str | None = None
    last_name: str | None = None
    email: str | None = None
    title: str | None = None
    phone: str | None = None
    timezone: UserTimezone | None = None
    avatar_url: str | None = None
    is_app_user: bool | None = None
    is_admin: bool | None = None
    is_owner: bool | None = None
    is_guest: bool | None = None


@dataclass(kw_only=True, slots=True)
class ChannelRecord(ChannelRef):
    #: Peer user of a 1:1 DM.
    im_user_id: str | None = None


@dataclass(kw_only=True, slots=True)
class UsergroupRecord:
    id: str
    handle: str
    name: str | None = None
    users: list[str] | None = None
    #: Switched off in Slack: not offered any more, but its handle still renders old mentions.
    disabled: bool | None = None


def to_usergroup_record(raw: Obj) -> UsergroupRecord | None:
    """A user group as ``usergroups.list`` and the ``subteam_*`` frames carry it."""
    id = _s(raw.get("id"))
    if not id:
        return None
    users = raw.get("users")
    date_delete = _num(raw.get("date_delete"))
    return UsergroupRecord(
        id=id,
        handle=_s(raw.get("handle")) or "",
        name=_s(raw.get("name")),
        users=[u for u in users if isinstance(u, str)] if isinstance(users, list) else None,
        disabled=date_delete != 0 if date_delete is not None else None,
    )


def _merge_usergroup(older: UsergroupRecord | None, newer: UsergroupRecord) -> UsergroupRecord:
    """``newer`` over ``older``; what ``newer`` does not say is kept."""
    if older is None:
        return newer
    return UsergroupRecord(
        id=newer.id,
        handle=newer.handle,
        name=newer.name if newer.name is not None else older.name,
        users=newer.users if newer.users is not None else older.users,
        disabled=newer.disabled if newer.disabled is not None else older.disabled,
    )


def to_user_record(raw: Obj, self_team_id: str) -> UserRecord:
    profile = _o(raw.get("profile"))
    name = _s(raw.get("name"))
    real_name = _s(raw.get("real_name")) or _s(profile.get("real_name"))
    display_name = _s(profile.get("display_name")) or real_name or name
    team_id = _s(raw.get("team_id")) or _s(profile.get("team"))
    expiration = _num(profile.get("status_expiration"))
    rec = UserRecord(
        id=str(raw.get("id")),
        is_bot=raw.get("is_bot") is True,
        status=UserStatus(
            emoji=_s(profile.get("status_emoji")) or "",
            text=_s(profile.get("status_text")) or "",
            expiration=expiration if expiration is not None else 0,
        ),
    )
    if name:
        rec.name = name
        rec.handle = name
    if display_name:
        rec.display_name = display_name
    if real_name:
        rec.real_name = real_name
    if team_id:
        rec.team_id = team_id
    # Enterprise-grid colleagues share the enterprise; stranger / foreign-team users are external.
    rec.is_external = raw.get("is_stranger") is True or (
        team_id is not None and team_id != self_team_id and not raw.get("enterprise_user")
    )
    if raw.get("deleted") is True:
        rec.deleted = True
    rec.first_name = _s(profile.get("first_name"))
    rec.last_name = _s(profile.get("last_name"))
    rec.email = _s(profile.get("email"))
    rec.title = _s(profile.get("title"))
    rec.phone = _s(profile.get("phone"))
    rec.avatar_url = _s(profile.get("image_512")) or _s(profile.get("image_original"))
    tz = _s(raw.get("tz"))
    if tz:
        offset = _num(raw.get("tz_offset"))
        rec.timezone = UserTimezone(
            id=tz, label=_s(raw.get("tz_label")), offset_seconds=offset if offset is not None else 0
        )
    if isinstance(raw.get("is_app_user"), bool):
        rec.is_app_user = raw["is_app_user"]
    if isinstance(raw.get("is_admin"), bool):
        rec.is_admin = raw["is_admin"]
    if isinstance(raw.get("is_owner"), bool) or isinstance(raw.get("is_primary_owner"), bool):
        rec.is_owner = raw.get("is_owner") is True or raw.get("is_primary_owner") is True
    if isinstance(raw.get("is_restricted"), bool) or isinstance(raw.get("is_ultra_restricted"), bool):
        rec.is_guest = raw.get("is_restricted") is True or raw.get("is_ultra_restricted") is True
    return rec


def to_channel_record(raw: Obj) -> ChannelRecord:
    rec = ChannelRecord(id=str(raw.get("id")))
    name = _s(raw.get("name"))
    if name:
        rec.name = name
    if isinstance(raw.get("is_im"), bool):
        rec.is_im = raw["is_im"]
    if isinstance(raw.get("is_mpim"), bool):
        rec.is_mpim = raw["is_mpim"]
    if isinstance(raw.get("is_private"), bool):
        rec.is_private = raw["is_private"]
    elif raw.get("is_group") is True or raw.get("is_im") is True or raw.get("is_mpim") is True:
        rec.is_private = True
    elif raw.get("is_channel") is True:
        rec.is_private = False
    if _s(raw.get("user")):
        rec.im_user_id = raw["user"]
    return rec


def to_dnd_info(raw: Obj) -> DndInfo:
    start = _num(raw.get("next_dnd_start_ts"))
    end = _num(raw.get("next_dnd_end_ts"))
    return DndInfo(
        enabled=raw.get("dnd_enabled") is True,
        next_start_ts=start if start is not None else 0,
        next_end_ts=end if end is not None else 0,
    )


def user_ref(rec: UserRef | None, id: str) -> UserRef:
    """Public :class:`UserRef` view of a record (drops record-only fields)."""
    if rec is None:
        return UserRef(id=id)
    return UserRef(
        id=id,
        name=rec.name or None,
        display_name=rec.display_name or None,
        handle=rec.handle or None,
        is_bot=rec.is_bot,
        is_external=rec.is_external,
    )


def channel_ref(rec: ChannelRef | None, id: str) -> ChannelRef:
    """Public :class:`ChannelRef` view of a record."""
    if rec is None:
        return ChannelRef(id=id)
    return ChannelRef(id=id, name=rec.name or None, is_private=rec.is_private, is_im=rec.is_im, is_mpim=rec.is_mpim)


@dataclass(slots=True)
class HydrationResult:
    #: False when the budget ran out before every lookup finished.
    complete: bool
    _all: asyncio.Future[Any] | None = field(default=None, repr=False)
    _draft: Draft | None = field(default=None, repr=False)
    _hydrator: Hydrator | None = field(default=None, repr=False)
    _up_to_date: bool = field(default=False, repr=False)

    def refresh(self) -> None:
        """Re-renders the draft with the names known now (no-op once complete)."""
        if self.complete or self._up_to_date or self._draft is None or self._hydrator is None:
            return
        self._up_to_date = self._all is None or self._all.done()
        self._hydrator.render(self._draft)

    async def remaining(self) -> None:
        """Completes all lookups and re-renders the draft."""
        if self._all is not None:
            await asyncio.shield(self._all)
        if self._draft is not None and self._hydrator is not None:
            self._up_to_date = True
            self._draft.render(self._hydrator.resolver)


class Hydrator:
    def __init__(self, core: GabrielCore, logger: Logger) -> None:
        self._core = core
        self._logger = logger
        self._usergroups: dict[str, UsergroupRecord] = {}
        self.my_subteams: set[str] = set()
        #: Groups whose membership is known (in ``my_subteams`` or not).
        self._known_subteams: set[str] = set()
        #: The whole list was read and frames have kept it current since.
        self._usergroups_complete = False
        self._usergroups_loading: asyncio.Task[None] | None = None
        #: Groups a frame changed while the list was being read: the frame is newer than the response.
        self._usergroups_touched: set[str] = set()
        #: Same, for my membership.
        self._memberships_touched: set[str] = set()
        #: message ts → thread root ts ("" = not in a thread)
        self._thread_roots: LruCache[str, str] = LruCache(20_000, 60 * 60.0)

        async def load_users(ids: list[str]) -> dict[str, UserRecord]:
            res = await core.call_edge_api(
                "users/info",
                {
                    "check_interaction": True,
                    "include_profile_only_users": True,
                    "updated_ids": {id: 0 for id in ids},
                },
            )
            team_id = core.session.team_id
            out: dict[str, UserRecord] = {}
            for raw in res.get("results") or []:
                if isinstance(raw, dict) and _s(raw.get("id")):
                    out[str(raw["id"])] = to_user_record(raw, team_id)
            return out

        async def load_channels(ids: list[str]) -> dict[str, ChannelRecord]:
            res = await core.call_edge_api(
                "channels/info", {"check_membership": True, "updated_ids": {id: 0 for id in ids}}
            )
            out: dict[str, ChannelRecord] = {}
            for raw in res.get("results") or []:
                if isinstance(raw, dict) and _s(raw.get("id")):
                    out[str(raw["id"])] = to_channel_record(raw)
            return out

        # 1:1 DMs are not served by EdgeAPI; resolve them one by one via conversations.info.
        async def load_ims(ids: list[str]) -> dict[str, ChannelRecord]:
            from ..errors import GabrielError

            out: dict[str, ChannelRecord] = {}
            for id in ids:
                try:
                    res = await core.call_web_api(
                        "conversations.info", {"channel": id}, RequestOpts(reason="resolve-dm-info")
                    )
                    if isinstance(res.get("channel"), dict):
                        out[id] = to_channel_record(res["channel"])
                except GabrielError as err:
                    if err.code != "CHANNEL_NOT_FOUND":
                        raise
            return out

        self.users: BatchLoader[UserRecord] = BatchLoader(load_users)
        self.channels: BatchLoader[ChannelRecord] = BatchLoader(load_channels)
        self._ims: BatchLoader[ChannelRecord] = BatchLoader(load_ims, max_batch=10, concurrency=1)
        #: Synchronous name lookup used for Markdown rendering.
        self.resolver = EntityResolver(
            user_name=self._user_name, channel_name=self._channel_name, usergroup_handle=self._usergroup_handle
        )

    def _user_name(self, id: str) -> str | None:
        rec = self.users.peek(id)
        return rec.display_name if rec is not None else None

    def _channel_name(self, id: str) -> str | None:
        ch = self.peek_channel(id)
        if ch is None:
            return None
        if ch.is_im and ch.im_user_id:
            peer = self.users.peek(ch.im_user_id)
            return f"@{peer.display_name}" if peer is not None and peer.display_name else None
        return ch.name

    def _usergroup_handle(self, id: str) -> str | None:
        g = self._usergroups.get(id)
        return g.handle if g is not None and g.handle else None

    def _channel_loader(self, id: str) -> BatchLoader[ChannelRecord]:
        return self._ims if id.startswith("D") else self.channels

    @property
    def self_user_id(self) -> str:
        """The signed-in user's ID (empty before the session is established)."""
        return self._core.session.user_id

    def peek_channel(self, id: str) -> ChannelRecord | None:
        return self._channel_loader(id).peek(id)

    def is_channel_known(self, id: str) -> bool:
        return self._channel_loader(id).is_known(id)

    def load_channel(self, id: str, *, fresh: bool = False) -> asyncio.Future[ChannelRecord | None]:
        return self._channel_loader(id).load(id, fresh=fresh)

    def prime_channel(self, rec: ChannelRecord) -> None:
        self._channel_loader(rec.id).prime(rec.id, rec)

    def invalidate_channel(self, id: str) -> None:
        self._channel_loader(id).invalidate(id)

    def usergroup(self, id: str) -> UsergroupRecord | None:
        return self._usergroups.get(id)

    def upsert_usergroup(self, rec: UsergroupRecord) -> None:
        self._usergroups_touched.add(rec.id)
        self._usergroups[rec.id] = _merge_usergroup(self._usergroups.get(rec.id), rec)

    def active_usergroups(self) -> list[UsergroupRecord]:
        """Every active group; complete once :meth:`load_usergroups` returned."""
        return [g for g in self._usergroups.values() if not g.disabled and g.handle]

    def set_subteam_membership(self, id: str, is_member: bool) -> None:
        """Records whether I belong to a user group."""
        self._memberships_touched.add(id)
        self._store_membership(id, is_member)

    def _store_membership(self, id: str, is_member: bool) -> None:
        self._known_subteams.add(id)
        if is_member:
            self.my_subteams.add(id)
        else:
            self.my_subteams.discard(id)

    def subteam_membership(self, id: str) -> bool | None:
        """Whether I belong to a user group; ``None`` when not known."""
        if id in self.my_subteams:
            return True
        return False if id in self._known_subteams else None

    def record_thread_root(self, ts: str, root_ts: str | None) -> None:
        self._thread_roots.set(ts, root_ts or "")

    async def preload_usergroups(self) -> None:
        """Loads usergroup handles and my memberships (best effort)."""
        try:
            await self.load_usergroups()
        except Exception as err:
            self._logger.warn({"err": str(err)}, "usergroup preload failed; usergroup mentions may be incomplete")

    async def load_usergroups(self) -> None:
        """Reads the whole list unless it is known; concurrent callers share one request."""
        while not self._usergroups_complete:
            load = self._usergroups_loading
            if load is None:
                self._usergroups_touched.clear()
                self._memberships_touched.clear()
                load = asyncio.ensure_future(self._read_usergroups())
                self._usergroups_loading = load
                load.add_done_callback(self._usergroups_read)
            # Shielded: a caller that gives up does not cancel the read for the others. A read that
            # expired meanwhile leaves the list incomplete, so the loop waits for the next one.
            await asyncio.shield(load)

    async def _read_usergroups(self) -> None:
        load = asyncio.current_task()
        res = await self._core.call_web_api(
            "usergroups.list", {"include_users": True}, RequestOpts(reason="gabriel-usergroups")
        )
        if self._usergroups_loading is load:
            self._store_usergroups(res.get("usergroups") or [])
            self._usergroups_complete = True

    def _usergroups_read(self, load: asyncio.Task[None]) -> None:
        if self._usergroups_loading is load:
            self._usergroups_loading = None
        if not load.cancelled():
            load.exception()  # seen here, so a read nobody waits for any more does not warn

    def expire_usergroups(self) -> None:
        """Frames may have been missed: the next :meth:`load_usergroups` reads the list again."""
        self._usergroups_complete = False
        self._usergroups_loading = None

    def _store_usergroups(self, raws: list[Any]) -> None:
        listed: set[str] = set()
        for raw in raws:
            rec = to_usergroup_record(raw) if isinstance(raw, dict) else None
            if rec is None:
                continue
            listed.add(rec.id)
            known = self._usergroups.get(rec.id)
            touched = rec.id in self._usergroups_touched
            if touched and known is not None:
                merged = _merge_usergroup(rec, known)
                merged.handle = known.handle or rec.handle
                self._usergroups[rec.id] = merged
            else:
                if rec.disabled is None:
                    rec.disabled = False
                self._usergroups[rec.id] = _merge_usergroup(known, rec)
            if rec.users is not None and rec.id not in self._memberships_touched:
                self._store_membership(rec.id, self.self_user_id in rec.users)
        for id, group in self._usergroups.items():
            if id not in listed and id not in self._usergroups_touched:
                group.disabled = True

    async def thread_root_of(self, channel: str, ts: str) -> str | None:
        """Thread root of a message ts within a channel (None = not threaded)."""
        cached = self._thread_roots.get(ts)
        if cached is not None:
            return cached or None
        res = await self._core.call_web_api(
            "conversations.replies",
            {"channel": channel, "ts": ts, "limit": 1, "inclusive": True},
            RequestOpts(reason="history-api/fetchReplies"),
        )
        messages = res.get("messages") or []
        first = messages[0] if messages and isinstance(messages[0], dict) else None
        root = _s(first.get("thread_ts")) if first is not None else None
        self._thread_roots.set(ts, root or "")
        return root

    def _entity_lookups(self, draft: Draft) -> list[Awaitable[Any]]:
        """Lookups for the users and channels a draft names that are not cached yet."""
        tasks: list[Awaitable[Any]] = []
        for id in draft.needs.users:
            if not self.users.is_known(id):
                tasks.append(self.users.load(id))
        for id in draft.needs.channels:
            if not self.is_channel_known(id):
                tasks.append(self._load_channel_and_peer(id))
        return tasks

    def render(self, draft: Draft) -> None:
        try:
            draft.render(self.resolver)
        except Exception as err:
            self._logger.error({"err": str(err)}, "render failed")

    async def preload(self, drafts: list[Draft], budget: float) -> None:
        """Resolves the names a batch of drafts needs, in shared batched requests, waiting at most
        ``budget`` seconds. Gap recovery calls it before dispatching so backfilled events find a
        warm cache."""
        if budget <= 0:
            return
        tasks = [t for d in drafts for t in self._entity_lookups(d)]
        if not tasks:
            return
        await asyncio.wait({asyncio.ensure_future(self._settle_all(tasks))}, timeout=budget)

    async def hydrate(self, draft: Draft, budget: float) -> HydrationResult:
        """Starts entity lookups for a draft and renders it within ``budget`` seconds."""
        tasks = self._entity_lookups(draft)
        target = draft.reaction_target
        if target is not None:
            tasks.append(self._resolve_reaction_root(draft, target.channel, target.ts))

        def finish(complete: bool, all_fut: asyncio.Future[Any] | None) -> HydrationResult:
            self.render(draft)
            return HydrationResult(complete, all_fut, draft, self)

        if not tasks:
            return finish(True, None)
        all_fut = asyncio.ensure_future(self._settle_all(tasks))
        done, _ = await asyncio.wait({all_fut}, timeout=budget)
        return finish(all_fut in done, all_fut)

    async def _settle_all(self, tasks: list[Awaitable[Any]]) -> None:
        results = await asyncio.gather(*tasks, return_exceptions=True)
        for r in results:
            if isinstance(r, BaseException):
                self._logger.debug({"err": str(r)}, "hydration lookup failed")

    async def _load_channel_and_peer(self, id: str) -> None:
        ch = await self.load_channel(id)
        if ch is not None and ch.im_user_id and not self.users.is_known(ch.im_user_id):
            await self.users.load(ch.im_user_id)

    async def _resolve_reaction_root(self, draft: Draft, channel: str, ts: str) -> None:
        root = await self.thread_root_of(channel, ts)
        if root and isinstance(draft.event, ReactionEvent):
            draft.event.target.thread_root_ts = root

    async def fetch_dnd(self, ids: list[str]) -> dict[str, DndInfo]:
        """DND lookup in batches of 30 (``dnd.teamInfo``)."""
        out: dict[str, DndInfo] = {}
        for batch in chunk(list(dict.fromkeys(ids)), 30):
            res = await self._core.call_web_api(
                "dnd.teamInfo", {"users": ",".join(batch)}, RequestOpts(reason="fetchAndUpsertDndForUsers")
            )
            for uid, raw in (res.get("users") or {}).items():
                if isinstance(raw, dict):
                    out[uid] = to_dnd_info(raw)
        return out
