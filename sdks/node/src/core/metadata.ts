/**
 * Client identity metadata. The Slack Web client protocol rejects outdated
 * browser User-Agents ("browser is not supported"), so all HTTP and WebSocket
 * traffic carries one centrally managed, overridable identity.
 */
export interface ClientMetadata {
  /** Browser-compatible User-Agent sent on every request. */
  userAgent: string;
  /** Web client build timestamp, sent as `agent_version` / `_x_version_ts`. */
  agentVersion: string;
  /** `Origin` header for API and WebSocket requests. */
  origin: string;
  /**
   * First 8 characters of the web client's build ID, the prefix of `_x_id`. Belongs to
   * `agentVersion`: overriding that alone drops it, and `noversion` is sent like the web client does.
   */
  buildId?: string;
  /**
   * `sec-ch-ua` and `sec-ch-ua-platform` values. They belong to `userAgent`: overriding that alone
   * drops them, and no `sec-ch-ua*` header is sent.
   */
  secChUa?: string;
  secChUaPlatform?: string;
}

export const DEFAULT_CLIENT_METADATA: Readonly<ClientMetadata> = Object.freeze({
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
  agentVersion: "1798076254",
  origin: "https://app.slack.com",
  buildId: "60f3b3b0",
  secChUa: '"Chromium";v="158", "Not.A/Brand";v="24", "Google Chrome";v="158"',
  secChUaPlatform: '"macOS"',
});

/** Applies an override without mixing values of two browsers or two web client builds. */
export function resolveMetadata(override: Partial<ClientMetadata> = {}): ClientMetadata {
  const base: ClientMetadata = { ...DEFAULT_CLIENT_METADATA };
  if (override.agentVersion !== undefined) delete base.buildId;
  if (override.userAgent !== undefined) {
    delete base.secChUa;
    delete base.secChUaPlatform;
  }
  return { ...base, ...override };
}

/** Headers of the web client's Web API and EdgeAPI requests (spec/behavior.md §4). */
export function apiHeaders(m: ClientMetadata, cookie: string): Record<string, string> {
  return {
    Accept: "*/*",
    "Accept-Language": "en-US,en;q=0.9",
    Cookie: cookie,
    Origin: m.origin,
    Priority: "u=1, i",
    ...(m.secChUa ? { "Sec-Ch-Ua": m.secChUa, "Sec-Ch-Ua-Mobile": "?0" } : {}),
    ...(m.secChUa && m.secChUaPlatform ? { "Sec-Ch-Ua-Platform": m.secChUaPlatform } : {}),
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-site",
    "User-Agent": m.userAgent,
  };
}

/** Headers of the web client's WebSocket handshake (spec/behavior.md §5.1). */
export function handshakeHeaders(m: ClientMetadata, cookie: string): Record<string, string> {
  return {
    "Accept-Encoding": "gzip, deflate, br, zstd",
    "Accept-Language": "en-US,en;q=0.9",
    "Cache-Control": "no-cache",
    Cookie: cookie,
    Origin: m.origin,
    Pragma: "no-cache",
    "User-Agent": m.userAgent,
  };
}

/** Network endpoints. Overridable for tests, proxies and regional deployments. */
export interface Endpoints {
  /** Cookie → token exchange endpoint. */
  authUrl: string;
  /** Unauthenticated API base used by `auth.findTeam`. */
  publicApiBase: string;
  /** EdgeAPI base; `{teamId}/{endpoint}` is appended. */
  edgeApiBase: string;
  /** WebSocket gateway base URL. */
  wsBase: string;
  /**
   * Optional override for the workspace API base (normally derived from the team URL,
   * e.g. `https://your-workspace.slack.com/`).
   */
  workspaceApiBase?: string;
}

export const DEFAULT_ENDPOINTS: Readonly<Endpoints> = Object.freeze({
  authUrl: "https://app.slack.com/auth?app=client&response_type=json",
  publicApiBase: "https://slack.com/api/",
  edgeApiBase: "https://edgeapi.slack.com/cache/",
  wsBase: "wss://wss-primary.slack.com/",
});

/** Decoded `start_args` used by the web client handshake. */
export function buildStartArgs(agentVersion: string): string {
  const params = new URLSearchParams({
    agent: "client",
    org_wide_aware: "true",
    agent_version: agentVersion,
    eac_cache_ts: "true",
    cache_ts: "0",
    name_tagging: "true",
    only_self_subteams: "true",
    connect_only: "true",
    ms_latest: "true",
  });
  return `?${params.toString()}`;
}
