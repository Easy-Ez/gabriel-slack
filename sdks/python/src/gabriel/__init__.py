"""gabriel-slack — typed, AI-friendly real-time SDK for the Slack Web client protocol.

High level: :class:`GabrielClient` (ordered hydrated events, domain APIs, AI sandbox).
Low level:  :class:`GabrielCore` (raw frames, Web API / EdgeAPI / WebSocket primitives).
"""

from importlib.metadata import PackageNotFoundError, version

from .cli.session_store import SessionCookie, load_session_cookie
from .client.apis import (
    ActivityItem,
    ActivityPage,
    DirectConversation,
    DirectPage,
    FileInfo,
    HistoryMessage,
    HistoryPage,
    MessageReaction,
    ProfileField,
    SearchMessageHit,
    SearchPage,
    ThreadContext,
    ThreadMessage,
    ThreadWatchResult,
    UsergroupRef,
    UserInfo,
    UserProfile,
    WatchedThread,
)
from .client.chat import ChatSchedulerOptions, SendResult, UpdateResult
from .client.client import (
    AdvancedOptions,
    ConcurrencyOptions,
    EventContextImpl,
    EventStream,
    GabrielClient,
    HealthReport,
    HydrationOptions,
    LoopGuardOptions,
    RecoveryOptions,
)
from .client.context import EventContext, MessageMatcher, ReplyOptions
from .client.files import MAX_FILES_PER_MESSAGE, UploadFile, UploadManyResult
from .client.llm_context import to_llm_context
from .client.presence import PRESENCE_FRAME_MAX_BYTES, PROFILE_POOL_CAP, PresenceStatus, SubscriptionHandle
from .client.recovery import ExtraThread, ExtraThreadsContext
from .client.scope import ReadPolicy, ScopedClient, ScopedWriteAction, ScopePolicy, WritePolicy
from .client.stream import StreamController, StreamResult
from .core.auth import AuthOptions, AuthTeam, CookieExchangeResult, WorkspaceSession
from .core.core import KNOWN_FRAME_TYPES, GabrielCore, ProtocolDriftInfo
from .core.dbsc import BoundCookie, DeviceBoundSession
from .core.metadata import DEFAULT_CLIENT_METADATA, DEFAULT_ENDPOINTS, ClientMetadata, Endpoints
from .core.sign_in import (
    DeviceBindingOutcome,
    SignInResult,
    SignInStatus,
    WorkspaceInfo,
    list_workspaces,
    sign_in_with_browser,
)
from .core.types import MetricsSink, RawWsFrame, RequestOpts, WebSocketFactory, WebSocketLike
from .core.ws import WsState
from .errors import AttemptOutcome, GabrielError, GabrielErrorCode, RequestAttempt, is_gabriel_error
from .events.normalize import Draft, NormalizeContext, content_hash, lane_key_of, normalize_frame
from .events.types import *  # noqa: F403
from .events.types import __all__ as _event_names
from .markdown.attribution import (
    ATTRIBUTION_BLOCK_ID,
    DEFAULT_ATTRIBUTION_ICON,
    Attribution,
    AttributionCustom,
    AttributionInfo,
    AttributionOverride,
    AttributionPatch,
    AttributionPreset,
    DefaultAttribution,
    RenderedAttribution,
    parse_attribution,
    render_attribution,
)
from .markdown.blocks_to_markdown import EntityResolver, convert_blocks_to_markdown, mrkdwn_to_markdown
from .markdown.chunker import DEFAULT_CHUNK_BUDGET, chunk_markdown, heal_open_fence, measure_markdown
from .state.file import FileStateStore
from .state.store import MemoryStateStore, StateStore
from .util.aio import AbortController, AbortSignal
from .util.logger import Logger, console_logger, silent_logger, stdlib_logger
from .util.redact import redact_secret

try:
    __version__ = version("gabriel-slack")
except PackageNotFoundError:  # pragma: no cover - running from a source tree without metadata
    __version__ = "0.0.0"

__all__ = [
    "ATTRIBUTION_BLOCK_ID",
    "DEFAULT_ATTRIBUTION_ICON",
    "DEFAULT_CHUNK_BUDGET",
    "DEFAULT_CLIENT_METADATA",
    "DEFAULT_ENDPOINTS",
    "KNOWN_FRAME_TYPES",
    "PRESENCE_FRAME_MAX_BYTES",
    "PROFILE_POOL_CAP",
    "AbortController",
    "AbortSignal",
    "AdvancedOptions",
    "Attribution",
    "AttributionCustom",
    "AttributionInfo",
    "AttributionOverride",
    "AttributionPatch",
    "AttributionPreset",
    "AuthOptions",
    "BoundCookie",
    "DeviceBindingOutcome",
    "DeviceBoundSession",
    "AuthTeam",
    "ChatSchedulerOptions",
    "ClientMetadata",
    "ConcurrencyOptions",
    "CookieExchangeResult",
    "DefaultAttribution",
    "Draft",
    "Endpoints",
    "EntityResolver",
    "EventContext",
    "EventContextImpl",
    "EventStream",
    "FileInfo",
    "MAX_FILES_PER_MESSAGE",
    "UploadFile",
    "UploadManyResult",
    "FileStateStore",
    "GabrielClient",
    "GabrielCore",
    "GabrielError",
    "GabrielErrorCode",
    "RequestAttempt",
    "AttemptOutcome",
    "HealthReport",
    "HistoryMessage",
    "MessageReaction",
    "ActivityItem",
    "ActivityPage",
    "DirectConversation",
    "DirectPage",
    "HistoryPage",
    "HydrationOptions",
    "Logger",
    "LoopGuardOptions",
    "MemoryStateStore",
    "MessageMatcher",
    "MetricsSink",
    "NormalizeContext",
    "PresenceStatus",
    "ProtocolDriftInfo",
    "RawWsFrame",
    "ReadPolicy",
    "RecoveryOptions",
    "ExtraThread",
    "ExtraThreadsContext",
    "RenderedAttribution",
    "ReplyOptions",
    "RequestOpts",
    "ScopePolicy",
    "ScopedClient",
    "ScopedWriteAction",
    "ProfileField",
    "SearchMessageHit",
    "SearchPage",
    "SendResult",
    "SessionCookie",
    "SignInResult",
    "SignInStatus",
    "StateStore",
    "StreamController",
    "StreamResult",
    "SubscriptionHandle",
    "ThreadContext",
    "ThreadMessage",
    "ThreadWatchResult",
    "UpdateResult",
    "UserInfo",
    "UsergroupRef",
    "UserProfile",
    "WatchedThread",
    "WebSocketFactory",
    "WebSocketLike",
    "WorkspaceInfo",
    "WorkspaceSession",
    "WritePolicy",
    "WsState",
    "__version__",
    "chunk_markdown",
    "console_logger",
    "content_hash",
    "convert_blocks_to_markdown",
    "heal_open_fence",
    "is_gabriel_error",
    "lane_key_of",
    "list_workspaces",
    "load_session_cookie",
    "measure_markdown",
    "mrkdwn_to_markdown",
    "normalize_frame",
    "parse_attribution",
    "redact_secret",
    "render_attribution",
    "sign_in_with_browser",
    "silent_logger",
    "stdlib_logger",
    "to_llm_context",
    *_event_names,
]
