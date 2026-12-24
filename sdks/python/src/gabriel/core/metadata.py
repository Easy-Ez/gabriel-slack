"""Client identity metadata and network endpoints.

The Slack Web client protocol rejects outdated browser User-Agents ("browser is not
supported"), so all HTTP and WebSocket traffic carries one centrally managed, overridable
identity.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, replace
from urllib.parse import urlencode


@dataclass(frozen=True, slots=True)
class ClientMetadata:
    #: Browser-compatible User-Agent sent on every request.
    user_agent: str
    #: Web client build timestamp, sent as ``agent_version`` / ``_x_version_ts``.
    agent_version: str
    #: ``Origin`` header for API and WebSocket requests.
    origin: str
    #: First 8 characters of the web client's build ID, the prefix of ``_x_id``. Belongs to
    #: ``agent_version``: overriding that alone drops it, and ``noversion`` is sent like the web
    #: client does.
    build_id: str | None = None
    #: ``sec-ch-ua`` and ``sec-ch-ua-platform`` values. They belong to ``user_agent``: overriding that
    #: alone drops them, and no ``sec-ch-ua*`` header is sent.
    sec_ch_ua: str | None = None
    sec_ch_ua_platform: str | None = None


DEFAULT_CLIENT_METADATA = ClientMetadata(
    user_agent=(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/158.0.0.0 Safari/537.36"
    ),
    agent_version="1798076254",
    origin="https://app.slack.com",
    build_id="60f3b3b0",
    sec_ch_ua='"Chromium";v="158", "Not.A/Brand";v="24", "Google Chrome";v="158"',
    sec_ch_ua_platform='"macOS"',
)


def resolve_metadata(override: ClientMetadata | Mapping[str, str] | None = None) -> ClientMetadata:
    """Applies an override without mixing values of two browsers or two web client builds."""
    if isinstance(override, ClientMetadata):
        return override
    changes: dict[str, str | None] = {}
    if override and "agent_version" in override:
        changes["build_id"] = None
    if override and "user_agent" in override:
        changes.update(sec_ch_ua=None, sec_ch_ua_platform=None)
    return replace(DEFAULT_CLIENT_METADATA, **{**changes, **(override or {})})  # type: ignore[arg-type]


def api_headers(m: ClientMetadata, cookie: str) -> dict[str, str]:
    """Headers of the web client's Web API and EdgeAPI requests (spec/behavior.md §4)."""
    headers = {
        "Accept": "*/*",
        "Accept-Language": "en-US,en;q=0.9",
        "Cookie": cookie,
        "Origin": m.origin,
        "Priority": "u=1, i",
    }
    if m.sec_ch_ua:
        headers.update({"Sec-Ch-Ua": m.sec_ch_ua, "Sec-Ch-Ua-Mobile": "?0"})
        if m.sec_ch_ua_platform:
            headers["Sec-Ch-Ua-Platform"] = m.sec_ch_ua_platform
    headers.update(
        {
            "Sec-Fetch-Dest": "empty",
            "Sec-Fetch-Mode": "cors",
            "Sec-Fetch-Site": "same-site",
            "User-Agent": m.user_agent,
        }
    )
    return headers


def handshake_headers(m: ClientMetadata, cookie: str) -> dict[str, str]:
    """Headers of the web client's WebSocket handshake (spec/behavior.md §5.1)."""
    return {
        "Accept-Encoding": "gzip, deflate, br, zstd",
        "Accept-Language": "en-US,en;q=0.9",
        "Cache-Control": "no-cache",
        "Cookie": cookie,
        "Origin": m.origin,
        "Pragma": "no-cache",
        "User-Agent": m.user_agent,
    }


@dataclass(frozen=True, slots=True)
class Endpoints:
    """Network endpoints. Overridable for tests, proxies and regional deployments."""

    #: Cookie → token exchange endpoint.
    auth_url: str = "https://app.slack.com/auth?app=client&response_type=json"
    #: Unauthenticated API base used by ``auth.findTeam``.
    public_api_base: str = "https://slack.com/api/"
    #: EdgeAPI base; ``{team_id}/{endpoint}`` is appended.
    edge_api_base: str = "https://edgeapi.slack.com/cache/"
    #: WebSocket gateway base URL.
    ws_base: str = "wss://wss-primary.slack.com/"
    #: Optional override for the workspace API base (normally derived from the team URL,
    #: e.g. ``https://your-workspace.slack.com/``).
    workspace_api_base: str | None = None


DEFAULT_ENDPOINTS = Endpoints()


def build_start_args(agent_version: str) -> str:
    """Decoded ``start_args`` used by the web client handshake."""
    params = {
        "agent": "client",
        "org_wide_aware": "true",
        "agent_version": agent_version,
        "eac_cache_ts": "true",
        "cache_ts": "0",
        "name_tagging": "true",
        "only_self_subteams": "true",
        "connect_only": "true",
        "ms_latest": "true",
    }
    return f"?{urlencode(params)}"
