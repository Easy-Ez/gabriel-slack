import { GabrielError } from "../errors.js";
import { anySignal, Singleflight, sleep } from "../util/async.js";
import type { Logger } from "../util/logger.js";
import { silentLogger } from "../util/logger.js";
import { redactSecret } from "../util/redact.js";
import { boundExpiry, challengeFrom, isRefreshable, refreshSession, requestRefreshChallenge, type DeviceBoundSession, type SessionChallenge } from "./dbsc.js";
import type { ClientMetadata, Endpoints } from "./metadata.js";
import type { FetchLike } from "./types.js";

/** One workspace the session cookie is signed in to. `token` is sensitive. */
export interface AuthTeam {
  id: string;
  name: string;
  domain: string;
  url: string;
  userId: string;
  token: string;
}

export interface CookieExchangeResult {
  teams: AuthTeam[];
  /** Login timestamp reported by the exchange endpoint. */
  lc?: string;
}

/** Active workspace session. Never log or serialize this object. */
export interface WorkspaceSession {
  teamId: string;
  teamName?: string;
  domain: string;
  /** Workspace API base, e.g. `https://your-workspace.slack.com/`. */
  apiBase: string;
  userId: string;
  token: string;
  cookieD: string;
}

export type AuthState = "UNINITIALIZED" | "VALID" | "REFRESHING" | "AUTH_DEAD";

export type RefreshTrigger = "invalid_auth" | "token_expired" | "device_bound_session";

/** Refresh the bound cookie this long before it expires. */
export const BOUND_COOKIE_REFRESH_LEAD_MS = 3 * 60_000;

export type AuthEvent =
  | { type: "refreshed"; teamId: string; trigger: RefreshTrigger; refreshedAt: number }
  | { type: "dead"; teamId: string; reason: string };

export interface AuthOptions {
  /** Required. Root session credential: the `.slack.com` `d` cookie (`xoxd-…`). */
  cookieD: string;
  /** Optional workspace token (`xoxc-…`). Derived from `cookieD` when omitted. */
  token?: string;
  /** Workspace domain (`your-workspace` / `your-workspace.slack.com`) or team ID. */
  workspace?: string;
  /** Allow-list of team IDs. Starting against any other workspace is refused. */
  allowedTeams?: string[];
  /**
   * Device-bound session state (spec §3.1), from `signInWithBrowser()` or an imported browser
   * session. Secret. Omit for an ordinary session.
   */
  deviceBoundSession?: DeviceBoundSession;
}

interface AuthDeps {
  fetch: FetchLike;
  metadata: ClientMetadata;
  endpoints: Endpoints;
  logger?: Logger;
  now?: () => number;
}

function baseHeaders(metadata: ClientMetadata): Record<string, string> {
  return { "User-Agent": metadata.userAgent, Accept: "application/json" };
}

function boundElsewhereError(): GabrielError {
  return new GabrielError(
    "AUTH_DEAD",
    "Slack requires a device-bound session cookie this client cannot renew (the session was bound by a browser); sign in again, e.g. `gabriel auth login`",
  );
}

function normalizeCookie(cookieD: string): string {
  // Cookies copied from DevTools are often URL-decoded; the wire format is encoded.
  const trimmed = cookieD.trim();
  return /[+/=]/.test(trimmed) && !/%[0-9A-F]{2}/i.test(trimmed) ? encodeURIComponent(trimmed) : trimmed;
}

/**
 * Exchanges the session cookie for every signed-in workspace's token and metadata
 * (`GET {authUrl}` carrying only `Cookie: d=…`).
 */
export async function exchangeCookie(deps: AuthDeps, cookieD: string, signal?: AbortSignal): Promise<CookieExchangeResult> {
  let resp: Response;
  try {
    resp = await deps.fetch(deps.endpoints.authUrl, {
      headers: { ...baseHeaders(deps.metadata), Cookie: `d=${normalizeCookie(cookieD)}` },
      redirect: "manual",
      signal: signal ?? AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new GabrielError("NETWORK_TIMEOUT", "cookie exchange request failed", { cause: err });
  }
  if (resp.status >= 300 && resp.status < 400) {
    throw new GabrielError("AUTH_DEAD", `cookie exchange redirected (HTTP ${resp.status}); the session cookie is not signed in`);
  }
  if (resp.status === 401 || resp.status === 403) {
    const body = await resp.text().catch(() => "");
    // Slack rejects outdated browsers with 403 "browser is not supported": a client-identity
    // problem, not a dead session — never enter the terminal AUTH_DEAD state for it.
    if (/browser|not supported|unsupported/i.test(body)) {
      throw new GabrielError(
        "INVALID_STATE",
        "Slack rejected the client User-Agent as outdated; set advanced.metadata.userAgent to a current Chrome User-Agent",
      );
    }
    throw new GabrielError("AUTH_DEAD", `cookie exchange rejected (HTTP ${resp.status})`);
  }
  if (resp.status === 429) {
    const retryAfter = Number(resp.headers.get("retry-after") ?? "5");
    throw new GabrielError("RATE_LIMITED", "cookie exchange rate limited", { retryAfterMs: retryAfter * 1000 });
  }
  if (!resp.ok) {
    throw new GabrielError("SERVER_ERROR", `cookie exchange failed (HTTP ${resp.status})`);
  }
  let body: { teams?: Record<string, Record<string, unknown>>; lc?: string };
  try {
    body = (await resp.json()) as typeof body;
  } catch (err) {
    throw new GabrielError("AUTH_DEAD", "cookie exchange returned a non-JSON response (likely a sign-in page)", { cause: err });
  }
  const teams: AuthTeam[] = [];
  for (const [key, raw] of Object.entries(body.teams ?? {})) {
    const token = typeof raw.token === "string" ? raw.token : "";
    if (!token) continue;
    teams.push({
      id: typeof raw.id === "string" ? raw.id : key,
      name: typeof raw.name === "string" ? raw.name : "",
      domain: typeof raw.domain === "string" ? raw.domain : "",
      url: typeof raw.url === "string" ? raw.url : "",
      userId: typeof raw.user_id === "string" ? raw.user_id : "",
      token,
    });
  }
  if (teams.length === 0) {
    throw new GabrielError("AUTH_DEAD", "cookie exchange returned no signed-in workspaces");
  }
  return body.lc === undefined ? { teams } : { teams, lc: body.lc };
}

/** Probes a workspace's sign-in policy (e.g. whether SSO is required). Requires no credentials. */
export async function findTeam(deps: AuthDeps, domain: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const clean = domain.trim().replace(/^https?:\/\//, "").replace(/\.slack\.com\/?$/i, "");
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/i.test(clean)) {
    throw new GabrielError("INVALID_ARGUMENT", "domain: expected a workspace subdomain like \"your-workspace\"");
  }
  const resp = await deps.fetch(new URL("auth.findTeam", deps.endpoints.publicApiBase), {
    method: "POST",
    headers: { ...baseHeaders(deps.metadata), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ domain: clean }),
    signal: anySignal(signal, AbortSignal.timeout(15_000)),
  });
  if (!resp.ok) throw new GabrielError("SERVER_ERROR", `auth.findTeam failed (HTTP ${resp.status})`);
  return (await resp.json()) as Record<string, unknown>;
}

export function selectTeam(teams: AuthTeam[], workspace?: string): AuthTeam {
  if (workspace) {
    const wanted = workspace.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\.slack\.com\/?$/, "").replace(/\/$/, "");
    const match = teams.find(
      (t) => t.id.toLowerCase() === wanted || t.domain.toLowerCase() === wanted || t.name.toLowerCase() === wanted,
    );
    if (!match) {
      throw new GabrielError(
        "INVALID_ARGUMENT",
        `workspace "${workspace}" is not among the signed-in workspaces (${teams.map((t) => t.domain).join(", ")})`,
      );
    }
    return match;
  }
  if (teams.length === 1) return teams[0]!;
  throw new GabrielError(
    "INVALID_ARGUMENT",
    `the session is signed in to ${teams.length} workspaces; pass \`workspace\` to choose one of: ${teams.map((t) => t.domain).join(", ")}`,
  );
}

function apiBaseFromTeam(team: { url: string; domain: string }, override?: string): string {
  if (override) return override.endsWith("/") ? override : `${override}/`;
  if (team.url) return team.url.endsWith("/") ? team.url : `${team.url}/`;
  return `https://${team.domain}.slack.com/`;
}

/**
 * Credential state machine: VALID → REFRESHING → VALID | AUTH_DEAD.
 * Concurrent `refresh()` calls collapse into one exchange (singleflight), and a
 * dead root credential is terminal — no further retries are attempted.
 */
export class AuthManager {
  private session: WorkspaceSession | undefined;
  private stateValue: AuthState = "UNINITIALIZED";
  private readonly flight = new Singleflight<void>();
  private binding: DeviceBoundSession | undefined;
  private bindingVersionValue = 0;
  private bindingTimer: NodeJS.Timeout | undefined;
  private readonly listeners = new Set<(evt: AuthEvent) => void>();
  private readonly logger: Logger;
  private readonly now: () => number;

  constructor(
    private readonly opts: AuthOptions,
    private readonly deps: AuthDeps,
  ) {
    if (typeof opts.cookieD !== "string" || opts.cookieD.trim().length < 8) {
      throw new GabrielError("INVALID_ARGUMENT", "auth.cookieD is required (the `d` session cookie)");
    }
    this.logger = deps.logger ?? silentLogger;
    this.now = deps.now ?? Date.now;
    const b = opts.deviceBoundSession;
    if (b !== undefined) {
      if (!b || !Array.isArray(b.cookies) || b.cookies.length === 0 || b.cookies.some((c) => !c || typeof c.name !== "string" || typeof c.value !== "string")) {
        throw new GabrielError("INVALID_ARGUMENT", "auth.deviceBoundSession needs at least one bound cookie ({ name, value })");
      }
      this.binding = { ...b, cookies: b.cookies.map((c) => ({ ...c })) };
    }
  }

  /** Whether the session is device-bound (spec §3.1). */
  get deviceBound(): boolean {
    return this.binding !== undefined;
  }

  /** Changes every time the bound cookies are replaced; lets late callers detect a refresh. */
  get bindingVersion(): number {
    return this.bindingVersionValue;
  }

  /** Earliest expiry of the bound cookies (epoch ms), when known. */
  get boundCookieExpiresAt(): number | undefined {
    return boundExpiry(this.binding);
  }

  /** `Cookie` header for Slack requests: `d` plus the bound cookies that have not expired. */
  cookieHeader(): string {
    const cookieD = this.session?.cookieD ?? normalizeCookie(this.opts.cookieD);
    const now = this.now();
    const bound = (this.binding?.cookies ?? []).filter((c) => c.value && (c.expiresAt === undefined || c.expiresAt > now));
    return [`d=${cookieD}`, ...bound.map((c) => `${c.name}=${c.value}`)].join("; ");
  }

  /**
   * True when the SDK can and should renew the bound cookie now: it holds the key and the cookie
   * expires within the refresh lead (or already has). An imported binding is used until Slack
   * rejects it.
   */
  bindingStale(): boolean {
    if (!isRefreshable(this.binding)) return false;
    const exp = boundExpiry(this.binding);
    return exp !== undefined && exp - this.now() <= BOUND_COOKIE_REFRESH_LEAD_MS;
  }

  get state(): AuthState {
    return this.stateValue;
  }

  onEvent(listener: (evt: AuthEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Resolves the workspace session (exchange or token verification). */
  async initialize(verifyToken?: (session: WorkspaceSession) => Promise<{ teamId: string; userId: string }>): Promise<WorkspaceSession> {
    const cookieD = normalizeCookie(this.opts.cookieD);
    let session: WorkspaceSession;
    if (this.opts.token && this.opts.workspace && verifyToken) {
      const domain = this.opts.workspace.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\.slack\.com\/?$/, "").replace(/\/$/, "");
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(domain)) {
        throw new GabrielError("INVALID_ARGUMENT", "auth.workspace must be a workspace subdomain like \"your-workspace\" when a token is supplied");
      }
      const provisional: WorkspaceSession = {
        teamId: "",
        domain,
        apiBase: apiBaseFromTeam({ url: "", domain }, this.deps.endpoints.workspaceApiBase),
        userId: "",
        token: this.opts.token,
        cookieD,
      };
      const ident = await verifyToken(provisional);
      session = { ...provisional, teamId: ident.teamId, userId: ident.userId };
    } else {
      const { teams } = await exchangeCookie(this.deps, cookieD);
      const team = selectTeam(teams, this.opts.workspace);
      session = {
        teamId: team.id,
        teamName: team.name,
        domain: team.domain,
        apiBase: apiBaseFromTeam(team, this.deps.endpoints.workspaceApiBase),
        userId: team.userId,
        token: team.token,
        cookieD,
      };
    }
    if (this.opts.allowedTeams && this.opts.allowedTeams.length > 0 && !this.opts.allowedTeams.includes(session.teamId)) {
      throw new GabrielError("PERMISSION_DENIED", `team ${session.teamId} is not in auth.allowedTeams`);
    }
    this.session = session;
    this.stateValue = "VALID";
    this.logger.info({ teamId: session.teamId, token: redactSecret(session.token), deviceBound: this.deviceBound }, "workspace session ready");
    if (this.binding && this.bindingStale() && isRefreshable(this.binding)) await this.refresh("device_bound_session");
    this.scheduleBindingRefresh();
    return session;
  }

  current(): WorkspaceSession {
    if (this.stateValue === "AUTH_DEAD") throw new GabrielError("AUTH_DEAD", "root session credential is no longer valid");
    if (!this.session) throw new GabrielError("INVALID_STATE", "auth is not initialized; call client.start() first");
    return this.session;
  }

  /**
   * Re-derives the workspace token. `failedToken` lets late callers detect that a
   * refresh already happened after their request failed, so they just replay.
   */
  refresh(trigger: RefreshTrigger, failedToken?: string): Promise<void> {
    if (this.stateValue === "AUTH_DEAD") return Promise.reject(new GabrielError("AUTH_DEAD", "root session credential is no longer valid"));
    if (trigger === "device_bound_session") return this.refreshBinding();
    if (this.session && failedToken !== undefined && this.session.token !== failedToken) return Promise.resolve();
    return this.flight.do("refresh", () => this.doRefresh(trigger));
  }

  /**
   * Renews the bound cookie (spec §3.1). `challenge` is the one Slack sent with a rejection, if
   * any; otherwise one is requested. `failedVersion` (see `bindingVersion`) lets late callers
   * skip a refresh that already happened. Rejects with `AUTH_DEAD` when the session cannot be
   * renewed: bound to a key this client does not hold, no key, or the refresh was refused.
   */
  refreshBinding(challenge?: SessionChallenge, failedVersion?: number): Promise<void> {
    if (this.stateValue === "AUTH_DEAD") return Promise.reject(new GabrielError("AUTH_DEAD", "root session credential is no longer valid"));
    if (failedVersion !== undefined && failedVersion !== this.bindingVersionValue) return Promise.resolve();
    return this.flight.do("binding", () => this.doRefreshBinding(challenge));
  }

  /**
   * Called when the WebSocket gateway answers `service not available`, which is also how it
   * rejects a device-bound session without a valid bound cookie. Returns `true` after renewing
   * the bound cookie, `false` when the session is not the cause (ordinary backoff applies).
   */
  async recoverBinding(): Promise<boolean> {
    if (this.stateValue === "AUTH_DEAD") throw new GabrielError("AUTH_DEAD", "root session credential is no longer valid");
    const version = this.bindingVersionValue;
    const check = await this.authTest(this.cookieHeader()).catch(() => undefined);
    if (!check || check.status !== 403) return false;
    if (this.binding) {
      await this.refreshBinding(check.challenge, version);
      return true;
    }
    if (check.challenge) {
      this.markDead("device_bound_elsewhere");
      throw boundElsewhereError();
    }
    return false;
  }

  private async doRefreshBinding(given?: SessionChallenge): Promise<void> {
    const session = this.current();
    const binding = this.binding;
    if (!binding) {
      // Slack demands a bound cookie for a session this client never registered.
      this.markDead("device_bound_elsewhere");
      throw boundElsewhereError();
    }
    if (!isRefreshable(binding)) {
      this.markDead("device_bound_session_expired");
      throw new GabrielError(
        "AUTH_DEAD",
        "the device-bound session cookie expired and this client holds no key to renew it (imported from a browser); sign in again, e.g. `gabriel auth login`",
      );
    }
    if (!this.isTrustedDbscUrl(binding.refreshUrl)) {
      this.markDead("device_bound_refresh_rejected");
      throw new GabrielError("AUTH_DEAD", "device-bound session refresh URL is not an https Slack URL; sign in again");
    }
    this.stateValue = "REFRESHING";
    try {
      const dbsc = { fetch: this.deps.fetch, userAgent: this.deps.metadata.userAgent, now: this.now };
      // A challenge Slack attached to a rejected request is used as is (spec §3.1).
      let challenge = given && (given.sessionId === undefined || given.sessionId === binding.sessionId) ? given : undefined;
      let renewed: DeviceBoundSession | undefined;
      if (!challenge) {
        // Standard DBSC: ask the refresh endpoint, which answers 403 with a challenge.
        const asked = await requestRefreshChallenge(dbsc, binding, this.cookieHeader());
        renewed = asked.renewed;
        challenge = asked.challenge;
      }
      if (!renewed && !challenge) {
        // Fallback: a request without the bound cookie is answered with a challenge.
        challenge = await this.probeChallenge();
        if (!challenge) {
          // Slack no longer asks for the bound cookie: the session is ordinary again.
          this.logger.warn({ teamId: session.teamId }, "session is no longer device-bound");
          this.binding = undefined;
          this.bindingVersionValue++;
          this.stateValue = "VALID";
          return;
        }
      }
      renewed ??= await refreshSession(dbsc, binding, this.cookieHeader(), challenge!.challenge);
      this.binding = renewed;
      this.bindingVersionValue++;
      this.stateValue = "VALID";
      this.logger.info({ teamId: session.teamId, expiresInMs: (boundExpiry(renewed) ?? this.now()) - this.now() }, "device-bound session cookie renewed");
      this.emit({ type: "refreshed", teamId: session.teamId, trigger: "device_bound_session", refreshedAt: this.now() });
      this.scheduleBindingRefresh();
    } catch (err) {
      if (err instanceof GabrielError && err.code === "AUTH_DEAD") {
        this.markDead("device_bound_refresh_rejected");
        throw err;
      }
      this.stateValue = "VALID";
      throw err instanceof GabrielError ? err : new GabrielError("NETWORK_TIMEOUT", "device-bound session refresh failed", { cause: err });
    }
  }

  /**
   * Fallback challenge source when the refresh endpoint gives none: a request without the bound
   * cookie is answered with 403 + `Secure-Session-Challenge` when the session is device-bound,
   * and normally otherwise.
   */
  private async probeChallenge(): Promise<SessionChallenge | undefined> {
    const { status, challenge } = await this.authTest(`d=${this.current().cookieD}`);
    if (challenge) return challenge;
    if (status >= 200 && status < 300) return undefined;
    throw new GabrielError("SERVER_ERROR", `device-bound session check failed (HTTP ${status})`);
  }

  /** `auth.test` with the given Cookie header; only the status and a DBSC challenge are read. */
  private async authTest(cookie: string): Promise<{ status: number; challenge?: SessionChallenge }> {
    const session = this.current();
    let resp: Response;
    try {
      resp = await this.deps.fetch(new URL("api/auth.test", session.apiBase), {
        method: "POST",
        headers: { ...baseHeaders(this.deps.metadata), Origin: this.deps.metadata.origin, Cookie: cookie },
        body: new URLSearchParams({ token: session.token }),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new GabrielError("NETWORK_TIMEOUT", "device-bound session check failed", { cause: err });
    }
    await resp.body?.cancel().catch(() => {});
    const challenge = challengeFrom(resp.headers);
    return { status: resp.status, ...(challenge ? { challenge } : {}) };
  }

  /** (Re)arms the scheduled bound-cookie refresh. Called on initialize and connect. */
  scheduleBindingRefresh(): void {
    clearTimeout(this.bindingTimer);
    this.bindingTimer = undefined;
    if (!isRefreshable(this.binding) || this.stateValue === "AUTH_DEAD") return;
    const exp = boundExpiry(this.binding);
    if (exp === undefined) return;
    const delay = Math.max(1_000, exp - BOUND_COOKIE_REFRESH_LEAD_MS - this.now());
    this.bindingTimer = setTimeout(() => {
      this.refreshBinding(undefined, this.bindingVersionValue).catch((err: unknown) => {
        if (err instanceof GabrielError && err.code === "AUTH_DEAD") return;
        this.logger.warn({ err: String(err) }, "scheduled device-bound session refresh failed; retrying on the next request");
        this.bindingTimer = setTimeout(() => this.scheduleBindingRefresh(), 30_000);
        this.bindingTimer.unref?.();
      });
    }, delay);
    this.bindingTimer.unref?.();
  }

  /** Session credentials go only to https Slack hosts (or the configured test/proxy hosts). */
  private isTrustedDbscUrl(url: string): boolean {
    try {
      const u = new URL(url);
      if (u.protocol !== "https:") return false;
      if (/(^|\.)slack\.com$/i.test(u.hostname)) return true;
      return [this.deps.endpoints.publicApiBase, this.deps.endpoints.authUrl].some((e) => new URL(e).hostname === u.hostname);
    } catch {
      return false;
    }
  }

  /** Stops the scheduled bound-cookie refresh. */
  dispose(): void {
    clearTimeout(this.bindingTimer);
    this.bindingTimer = undefined;
  }

  private async doRefresh(trigger: RefreshTrigger): Promise<void> {
    const session = this.current();
    this.stateValue = "REFRESHING";
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const { teams } = await exchangeCookie(this.deps, session.cookieD);
        const team = teams.find((t) => t.id === session.teamId);
        if (!team) {
          this.markDead("team_signed_out");
          throw new GabrielError("AUTH_DEAD", `the session is no longer signed in to team ${session.teamId}`);
        }
        this.session = { ...session, token: team.token, userId: team.userId || session.userId };
        this.stateValue = "VALID";
        this.emit({ type: "refreshed", teamId: session.teamId, trigger, refreshedAt: this.now() });
        return;
      } catch (err) {
        if (err instanceof GabrielError && err.code === "AUTH_DEAD") {
          this.markDead("cookie_invalid");
          throw err;
        }
        lastErr = err;
        await sleep(500 * 2 ** attempt);
      }
    }
    // Transient failure: keep the old token, a later request will retry the refresh.
    this.stateValue = "VALID";
    throw lastErr instanceof GabrielError ? lastErr : new GabrielError("NETWORK_TIMEOUT", "token refresh failed", { cause: lastErr });
  }

  /** Enters the terminal AUTH_DEAD state. */
  markDead(reason: string): void {
    if (this.stateValue === "AUTH_DEAD") return;
    this.stateValue = "AUTH_DEAD";
    this.dispose();
    this.logger.error({ teamId: this.session?.teamId, reason }, "root session credential is dead");
    this.emit({ type: "dead", teamId: this.session?.teamId ?? "", reason });
  }

  private emit(evt: AuthEvent): void {
    for (const l of this.listeners) {
      try {
        l(evt);
      } catch (err) {
        this.logger.error({ err: String(err) }, "auth listener threw");
      }
    }
  }
}
