import { GabrielError, TOKEN_INVALID_ERRORS, cancelledError, describeAttempts, fromSlackError, transportDetail, type AttemptOutcome, type RequestAttempt } from "../errors.js";
import { anySignal, fullJitterDelay, sleep } from "../util/async.js";
import type { Logger } from "../util/logger.js";
import type { AuthManager, WorkspaceSession } from "./auth.js";
import { challengeFrom } from "./dbsc.js";
import { apiHeaders, type ClientMetadata, type Endpoints } from "./metadata.js";
import type { FetchLike, MetricsSink, RequestOpts } from "./types.js";

export const DEFAULT_WEB_API_TIMEOUT_MS = 15_000;
export const DEFAULT_EDGE_API_TIMEOUT_MS = 10_000;

const READ_ONLY_PREFIXES = [
  "conversations.history",
  "conversations.replies",
  "conversations.info",
  "client.",
  "messages.list",
  "activity.feed",
  "users.",
  "usergroups.list",
  "usergroups.users.list",
  "dnd.",
  "search.",
  "files.info",
  "auth.test",
  "team.",
  "emoji.",
  "bots.info",
];

/** Overwrite-style or naturally idempotent writes that are safe to replay. */
const IDEMPOTENT_WRITES = new Set([
  "chat.update",
  "reactions.add",
  "reactions.remove",
  "conversations.mark",
  "subscriptions.thread.mark",
  "subscriptions.thread.add",
  "subscriptions.thread.remove",
  // Opens the DM / MPDM or returns the one that already exists.
  "conversations.open",
]);

export function isSafeToRetry(method: string, fields: Record<string, unknown>): boolean {
  if (READ_ONLY_PREFIXES.some((p) => method.startsWith(p))) return true;
  if (IDEMPOTENT_WRITES.has(method)) return true;
  // chat.postMessage is deduplicated server-side by client_msg_id.
  return method === "chat.postMessage" && typeof fields.client_msg_id === "string";
}

export interface HttpEngineDeps {
  fetch: FetchLike;
  auth: AuthManager;
  metadata: ClientMetadata;
  endpoints: Endpoints;
  logger: Logger;
  metrics: MetricsSink;
  maxRetries?: number;
  now?: () => number;
}

function encodeField(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

const SLACK_HOST = /(^|\.)slack(-edge|-files)?\.com$/i;

/** Credentials go only to https Slack hosts, or to explicitly configured endpoint hosts (tests, proxies). */
function isTrustedHost(url: string, endpoints: Endpoints): boolean {
  const u = new URL(url);
  const configured = [endpoints.edgeApiBase, endpoints.workspaceApiBase, endpoints.authUrl].filter(Boolean).map((e) => new URL(e!).host);
  if (configured.includes(u.host)) return u.protocol === "https:" || u.hostname === "localhost" || u.hostname === "127.0.0.1";
  return u.protocol === "https:" && SLACK_HOST.test(u.hostname);
}

/** Path of `target` resolved against `base` (no query), noting a change of host. */
function redirectTarget(target: string, base: string): string {
  try {
    const to = new URL(target, base);
    const path = to.pathname.length > 60 ? `${to.pathname.slice(0, 60)}…` : to.pathname;
    return to.host === new URL(base).host ? path : `${path} on another host`;
  } catch {
    return "an unparsable location";
  }
}

/**
 * What came back instead of a JSON object: media type, where a redirect pointed, body size.
 * Never the body (it can be a sign-in page) and never a query string.
 */
export function describeNonJson(resp: Response, requestUrl: string, bodyBytes: number): string {
  const media = (resp.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  const parts = [/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(media) ? media : "no content-type"];
  if (resp.redirected && resp.url) parts.push(`redirected to ${redirectTarget(resp.url, requestUrl)}`);
  const location = resp.headers.get("location");
  if (resp.status >= 300 && resp.status < 400 && location) parts.push(`location ${redirectTarget(location, requestUrl)}`);
  parts.push(`${bodyBytes} bytes`);
  return parts.join(", ");
}

/** The web client's request ID: its build ID (not a random value) and the time in seconds. */
function xId(buildId: string | undefined, now: number): string {
  return `${buildId ?? "noversion"}-${(now / 1000).toFixed(3)}`;
}

/**
 * Shared HTTP transport for Web API and EdgeAPI calls:
 * - default timeouts (Web API 15s, EdgeAPI 10s);
 * - one 429 cool-down bucket per method, shared by every caller;
 * - retries by idempotency class (reads, client_msg_id writes, overwrite writes);
 * - every failed attempt is recorded (outcome, duration, transport code) and carried by the
 *   error raised once retries are exhausted;
 * - transparent token refresh + single replay on invalid_auth;
 * - device-bound sessions: the bound cookie is renewed and the request replayed once when
 *   Slack answers 403 for it (spec §3.1).
 */
export class HttpEngine {
  private readonly cooldownUntil = new Map<string, number>();
  private readonly maxRetries: number;
  private readonly now: () => number;

  constructor(private readonly deps: HttpEngineDeps) {
    this.maxRetries = deps.maxRetries ?? 3;
    this.now = deps.now ?? Date.now;
  }

  /** Calls `POST {workspace}/api/{method}` with the web client's multipart form encoding. */
  callWebApi<T = Record<string, unknown>>(method: string, fields: Record<string, unknown> = {}, opts: RequestOpts = {}): Promise<T> {
    if (!/^[a-zA-Z][a-zA-Z0-9_.]{1,100}$/.test(method)) {
      return Promise.reject(new GabrielError("INVALID_ARGUMENT", `invalid Web API method name`));
    }
    const safe = opts.retry === "none" ? false : opts.retry === "safe" ? true : isSafeToRetry(method, fields);
    return this.execute<T>(`web:${method}`, method, safe, opts, DEFAULT_WEB_API_TIMEOUT_MS, (session, attempt) => {
      const url = new URL(`api/${method}`, session.apiBase);
      const { buildId, agentVersion } = this.deps.metadata;
      // Names, values and order of the web client. `_x_background`: no window has the focus.
      const query: Array<[string, string]> = [
        ["_x_id", xId(buildId, this.now())],
        ["_x_gantry", "true"],
        ["_x_desktop_ia", "4"],
        ["_x_ia_version", "ia4"],
        ["slack_route", session.teamId],
        ["_x_version_ts", agentVersion],
        ["_x_background", "true"],
        ["_x_frontend_build_type", "current"],
        ["_x_num_retries", String(attempt)],
      ];
      for (const [k, v] of query) url.searchParams.set(k, v);
      const form = new FormData();
      form.set("token", session.token);
      for (const [k, v] of Object.entries(fields)) {
        const encoded = encodeField(v);
        if (encoded !== undefined) form.set(k, encoded);
      }
      if (opts.reason) form.set("_x_reason", opts.reason);
      form.set("_x_mode", "online");
      form.set("_x_app_name", "client");
      form.set("_x_sonic", "true");
      return { url: url.toString(), init: { method: "POST", headers: this.apiHeaders(), body: form } };
    });
  }

  /** Calls `POST {edgeApiBase}{teamId}/{endpoint}` with a JSON body. */
  callEdgeApi<T = Record<string, unknown>>(endpoint: string, payload: Record<string, unknown> = {}, opts: RequestOpts = {}): Promise<T> {
    if (!/^[a-zA-Z]+\/[a-zA-Z]+$/.test(endpoint)) {
      return Promise.reject(new GabrielError("INVALID_ARGUMENT", "invalid EdgeAPI endpoint (expected e.g. \"users/info\")"));
    }
    const safe = opts.retry !== "none";
    return this.execute<T>(`edge:${endpoint}`, endpoint, safe, opts, DEFAULT_EDGE_API_TIMEOUT_MS, (session, attempt) => {
      const url = new URL(`${session.teamId}/${endpoint}`, this.deps.endpoints.edgeApiBase);
      url.searchParams.set("_x_app_name", "client");
      url.searchParams.set("_x_num_retries", String(attempt));
      return {
        url: url.toString(),
        init: {
          method: "POST",
          headers: { ...this.apiHeaders(), "Content-Type": "text/plain;charset=UTF-8" },
          body: JSON.stringify({ token: session.token, ...payload }),
        },
      };
    });
  }

  /**
   * Authenticated raw request (file transfer). Adds cookie + bearer token only for
   * Slack-owned hosts; never sends credentials to arbitrary URLs.
   */
  async fetchAuthenticated(url: string, init: RequestInit & { signal?: AbortSignal }, opts: { bearer?: boolean } = {}): Promise<Response> {
    const target = new URL(url);
    if (target.protocol !== "https:" || !SLACK_HOST.test(target.hostname)) {
      throw new GabrielError("INVALID_ARGUMENT", `refusing to send session credentials to non-Slack host ${target.hostname}`);
    }
    const session = this.deps.auth.current();
    const headers: Record<string, string> = { ...this.fileHeaders(), ...(init.headers as Record<string, string> | undefined) };
    if (opts.bearer !== false) headers.Authorization = `Bearer ${session.token}`;
    try {
      return await this.deps.fetch(target.toString(), { ...init, headers, redirect: "follow" });
    } catch (err) {
      if (init.signal?.aborted) throw cancelledError(init.signal.reason);
      throw new GabrielError("NETWORK_TIMEOUT", `request to ${target.hostname} failed`, { cause: err });
    }
  }

  private apiHeaders(): Record<string, string> {
    return apiHeaders(this.deps.metadata, this.deps.auth.cookieHeader());
  }

  private fileHeaders(): Record<string, string> {
    return {
      Cookie: this.deps.auth.cookieHeader(),
      Origin: this.deps.metadata.origin,
      "User-Agent": this.deps.metadata.userAgent,
    };
  }

  private async execute<T>(
    bucket: string,
    label: string,
    safe: boolean,
    opts: RequestOpts,
    defaultTimeout: number,
    build: (session: WorkspaceSession, attempt: number) => { url: string; init: RequestInit },
  ): Promise<T> {
    let attempt = 0;
    let authReplayed = false;
    let bindingReplayed = false;
    const attempts: RequestAttempt[] = opts.attempts ?? [];
    const record = (outcome: AttemptOutcome, startedAt: number, detail?: string) => {
      attempts.push({ outcome, durationMs: this.now() - startedAt, ...(detail ? { detail } : {}) });
    };
    const summary = () => ` (${describeAttempts(attempts)})`;
    for (;;) {
      if (opts.signal?.aborted) throw cancelledError(opts.signal.reason);
      await this.waitCooldown(bucket, opts.signal);
      const session = this.deps.auth.current();
      const bindingVersion = this.deps.auth.bindingVersion;
      const { url, init } = build(session, attempt);
      if (!isTrustedHost(url, this.deps.endpoints)) {
        throw new GabrielError("INVALID_ARGUMENT", `refusing to send session credentials to ${new URL(url).host}`);
      }
      const started = this.now();
      const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? defaultTimeout);
      let resp: Response;
      try {
        resp = await this.deps.fetch(url, { ...init, signal: anySignal(timeoutSignal, opts.signal) });
      } catch (err) {
        if (opts.signal?.aborted) {
          record("aborted", started);
          throw cancelledError(opts.signal.reason);
        }
        const timedOut = timeoutSignal.aborted;
        record(timedOut ? "timeout" : "network", started, timedOut ? undefined : transportDetail(err));
        if (safe && attempt < this.maxRetries) {
          await sleep(fullJitterDelay(attempt++, 500, 8_000), opts.signal);
          continue;
        }
        throw new GabrielError("NETWORK_TIMEOUT", `${label}: ${timedOut ? "request timed out" : "network error"}${summary()}`, { cause: err, attempts });
      } finally {
        this.deps.metrics.observe("api_request_latency_ms", this.now() - started, { method: label });
      }

      if (resp.status === 429) {
        const retryAfterMs = Math.max(1, Number(resp.headers.get("retry-after") ?? "5")) * 1000;
        this.extendCooldown(bucket, retryAfterMs);
        record("rate_limited", started, `retry-after ${retryAfterMs / 1000}s`);
        this.deps.metrics.increment("rate_limited_429_total", { method: label });
        this.deps.logger.warn({ method: label, retryAfterMs }, "rate limited");
        await resp.body?.cancel().catch(() => {});
        if (attempt < this.maxRetries) {
          attempt++;
          continue;
        }
        throw new GabrielError("RATE_LIMITED", `${label}: rate limited${summary()}`, { retryAfterMs, rawSlackError: "ratelimited", attempts });
      }
      if (resp.status === 403 && !bindingReplayed) {
        // A device-bound session whose bound cookie is missing or expired (spec §3.1).
        const challenge = challengeFrom(resp.headers);
        if (challenge || this.deps.auth.deviceBound) {
          await resp.body?.cancel().catch(() => {});
          bindingReplayed = true;
          record("slack_error", started, "HTTP 403 device-bound session");
          await this.deps.auth.refreshBinding(challenge, bindingVersion);
          continue;
        }
      }
      if (resp.status >= 500) {
        await resp.body?.cancel().catch(() => {});
        record("server_error", started, `HTTP ${resp.status}`);
        if (safe && attempt < this.maxRetries) {
          await sleep(fullJitterDelay(attempt++, 500, 8_000), opts.signal);
          continue;
        }
        throw new GabrielError("SERVER_ERROR", `${label}: HTTP ${resp.status}${summary()}`, { attempts });
      }

      let text: string;
      try {
        text = await resp.text();
      } catch (err) {
        // The body stream broke off (abort, timeout, reset) after the headers arrived.
        if (opts.signal?.aborted) {
          record("aborted", started);
          throw cancelledError(opts.signal.reason);
        }
        const timedOut = timeoutSignal.aborted;
        record(timedOut ? "timeout" : "network", started, timedOut ? undefined : transportDetail(err));
        if (safe && attempt < this.maxRetries) {
          await sleep(fullJitterDelay(attempt++, 500, 8_000), opts.signal);
          continue;
        }
        throw new GabrielError("NETWORK_TIMEOUT", `${label}: ${timedOut ? "request timed out" : "network error"} while reading the body${summary()}`, { cause: err, attempts });
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        const what = describeNonJson(resp, url, Buffer.byteLength(text));
        record("server_error", started, `HTTP ${resp.status} non-JSON: ${what}`);
        if (safe && attempt < this.maxRetries) {
          await sleep(fullJitterDelay(attempt++, 500, 8_000), opts.signal);
          continue;
        }
        throw new GabrielError("SERVER_ERROR", `${label}: HTTP ${resp.status} with a non-JSON body (${what})${attempts.length > 1 ? summary() : ""}`, { attempts });
      }
      const body = parsed as Record<string, unknown>;
      if (body.ok === false) {
        const slackError = typeof body.error === "string" ? body.error : "unknown_error";
        if (TOKEN_INVALID_ERRORS.has(slackError) && !authReplayed) {
          authReplayed = true;
          await this.deps.auth.refresh(slackError === "token_expired" ? "token_expired" : "invalid_auth", session.token);
          continue;
        }
        if ((slackError === "ratelimited" || slackError === "rate_limited") && attempt < this.maxRetries) {
          this.extendCooldown(bucket, 5_000);
          record("rate_limited", started, slackError);
          attempt++;
          continue;
        }
        const mapped = fromSlackError(label, slackError);
        if (mapped.retryable && mapped.code !== "TOKEN_EXPIRED") {
          record(mapped.code === "RATE_LIMITED" ? "rate_limited" : "slack_error", started, slackError);
          if (safe && attempt < this.maxRetries) {
            await sleep(fullJitterDelay(attempt++, 500, 8_000), opts.signal);
            continue;
          }
          if (attempts.length > 1) throw new GabrielError(mapped.code, `${mapped.message}${summary()}`, { rawSlackError: slackError, attempts });
        }
        throw mapped;
      }
      if (!resp.ok) throw new GabrielError("SLACK_API_ERROR", `${label}: HTTP ${resp.status}`);
      return body as T;
    }
  }

  /** Concurrent 429s of one method: the cool-down ends with the latest `Retry-After`, never earlier. */
  private extendCooldown(bucket: string, ms: number): void {
    const until = this.now() + ms;
    const current = this.cooldownUntil.get(bucket);
    if (current === undefined || until > current) this.cooldownUntil.set(bucket, until);
  }

  /** Waits until the method's cool-down is over, including extensions made while waiting. */
  private async waitCooldown(bucket: string, signal?: AbortSignal): Promise<void> {
    for (;;) {
      const until = this.cooldownUntil.get(bucket);
      if (until === undefined) return;
      const wait = until - this.now();
      if (wait <= 0) {
        this.cooldownUntil.delete(bucket);
        return;
      }
      await sleep(wait, signal);
    }
  }
}
