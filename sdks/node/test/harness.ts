import { createPublicKey, verify, type JsonWebKey } from "node:crypto";
import { EventEmitter } from "node:events";
import type { RawWsFrame, WebSocketLike } from "../src/core/types.js";
import { compareTs } from "../src/util/validate.js";
import { GabrielClient, type GabrielClientOptions } from "../src/client/client.js";

export const TEAM = "T0123456789";
export const SELF = "U0SELF00001";
export const TOKEN_1 = "xoxc-test-token-1";
export const COOKIE = "xoxd-test-cookie-value";

export const ENDPOINTS = {
  authUrl: "https://app.slack.test/auth?app=client&response_type=json",
  publicApiBase: "https://slack.test/api/",
  edgeApiBase: "https://edgeapi.slack.test/cache/",
  wsBase: "wss://ws.slack.test/",
};

export class FakeSocket extends EventEmitter implements WebSocketLike {
  readyState = 0;
  readonly sent: RawWsFrame[] = [];
  closedWith: number | undefined;

  constructor(readonly url: string, readonly headers: Record<string, string>) {
    super();
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as RawWsFrame);
    this.emit("sent", this.sent[this.sent.length - 1]);
  }

  close(code?: number): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closedWith = code;
    setImmediate(() => this.emit("close", code ?? 1000, Buffer.from("")));
  }

  // server-side helpers
  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  deliver(frame: RawWsFrame): void {
    this.emit("message", JSON.stringify(frame));
  }

  serverClose(code = 1006): void {
    this.readyState = 3;
    this.emit("close", code, Buffer.from(""));
  }

  sentOfType(type: string): RawWsFrame[] {
    return this.sent.filter((f) => f.type === type);
  }

  override removeAllListeners(): this {
    super.removeAllListeners();
    return this;
  }
}

type ApiHandler = (fields: Record<string, string>, call: number) => unknown | Promise<unknown>;

export interface ApiCall {
  method: string;
  fields: Record<string, string>;
}

/** Server side of a device-bound session (spec §3.1). */
export interface FakeBinding {
  sessionId: string;
  /** Public half of the key registered with StartSession; `undefined` = bound to a browser key the client lacks. */
  publicKey: JsonWebKey | undefined;
  dbd: string;
  expiresAt: number;
  /** Lifetime of a renewed cookie. */
  maxAgeMs: number;
  challenges: Set<string>;
  /** Successful renewals (a new bound cookie was issued). */
  refreshes: number;
  /** HTTP status the refresh endpoint answers with (200 = accept). */
  refreshStatus: number;
  /**
   * How the refresh endpoint answers a request without a proof: `challenge` (standard DBSC:
   * 403 + `Secure-Session-Challenge`) or `400` (what an earlier live probe observed).
   */
  unprovenRefresh: "challenge" | "400";
  /** 403 + challenge answers sent by the Web API / EdgeAPI to requests without `dbd`. */
  apiChallenges: number;
}

function cookiesOf(header: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/** In-memory Slack: Web API, EdgeAPI, cookie exchange and WebSocket gateway. */
export class FakeSlack {
  readonly sockets: FakeSocket[] = [];
  readonly calls: ApiCall[] = [];
  readonly edgeCalls: Array<{ endpoint: string; body: Record<string, unknown> }> = [];
  authCalls = 0;
  token = TOKEN_1;
  authAlive = true;
  autoHello = true;
  helloFast: boolean | ((n: number) => boolean) = false;
  users = new Map<string, Record<string, unknown>>();
  channels = new Map<string, Record<string, unknown>>();
  private readonly api = new Map<string, ApiHandler>();
  private readonly apiCounts = new Map<string, number>();
  fileBodies = new Map<string, { body: Uint8Array; contentType: string }>();
  /** Bytes posted to upload URLs (step 2 of files.upload), by path. */
  readonly uploads: Array<{ path: string; body: string }> = [];
  /** HTTP status the upload URL answers with, per upload (1-based); default 200. */
  uploadStatus: (n: number) => number = () => 200;
  postedTs = 1_800_000_000;
  /** Every new socket gets the gateway's `service not available` error frame (an outage). */
  gatewayDown = false;
  /** Device binding of the session; requests then need a valid `dbd` cookie. */
  binding: FakeBinding | undefined;
  private challengeSeq = 0;

  /** Binds the session. Returns the bound cookie the client should hold. */
  bind(publicKey: JsonWebKey | undefined, opts: { ttlMs?: number; maxAgeMs?: number; refreshStatus?: number } = {}): { name: string; value: string; expiresAt: number } {
    const expiresAt = Date.now() + (opts.ttlMs ?? 1_700_000);
    this.binding = {
      sessionId: "1234567890",
      publicKey,
      dbd: "dbd-value-0",
      expiresAt,
      maxAgeMs: opts.maxAgeMs ?? 1_700_000,
      challenges: new Set(),
      refreshes: 0,
      refreshStatus: opts.refreshStatus ?? 200,
      unprovenRefresh: "challenge",
      apiChallenges: 0,
    };
    return { name: "dbd", value: this.binding.dbd, expiresAt };
  }

  /** Whether the Cookie header satisfies the device binding. */
  private boundOk(cookie: string | null | undefined): boolean {
    const b = this.binding;
    if (!b) return true;
    return cookiesOf(cookie).dbd === b.dbd && Date.now() < b.expiresAt;
  }

  /** Slack's answer to a request lacking a valid bound cookie: 403, empty body, a challenge only when `dbd` is absent. */
  private boundRejection(cookie: string | null | undefined): Response {
    const b = this.binding!;
    const headers: Record<string, string> = { "content-type": "text/html" };
    if (cookiesOf(cookie).dbd === undefined) {
      b.apiChallenges++;
      headers["secure-session-challenge"] = this.issueChallenge();
    }
    return new Response("", { status: 403, headers });
  }

  private issueChallenge(): string {
    const b = this.binding!;
    const challenge = `challenge-${++this.challengeSeq}`;
    b.challenges.add(challenge);
    return `"${challenge}";id="${b.sessionId}"`;
  }

  private refresh(init: RequestInit | undefined): Response {
    const b = this.binding;
    const h = new Headers(init?.headers);
    if (!b || h.get("sec-secure-session-id") !== b.sessionId) return new Response("failed", { status: 400 });
    if (b.refreshStatus !== 200) return new Response("failed", { status: b.refreshStatus });
    const proof = h.get("secure-session-response");
    if (!proof) {
      if (b.unprovenRefresh === "400") return new Response("failed", { status: 400 });
      return new Response("", { status: 403, headers: { "secure-session-challenge": this.issueChallenge() } });
    }
    const [head, payload, sig] = proof.split(".");
    if (!head || !payload || !sig || !b.publicKey) return new Response("failed", { status: 400 });
    const { jti } = JSON.parse(Buffer.from(payload, "base64url").toString()) as { jti?: string };
    // A proof over an unknown (stale or reused) challenge gets a fresh one, as DBSC servers do.
    if (typeof jti === "string" && !b.challenges.has(jti)) return new Response("", { status: 403, headers: { "secure-session-challenge": this.issueChallenge() } });
    const ok =
      typeof jti === "string" &&
      b.challenges.delete(jti) &&
      verify("sha256", Buffer.from(`${head}.${payload}`), { key: createPublicKey({ key: b.publicKey, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url"));
    if (!ok) return new Response("failed", { status: 400 });
    b.refreshes++;
    b.dbd = `dbd-value-${b.refreshes}`;
    b.expiresAt = Date.now() + b.maxAgeMs;
    const headers = new Headers({ "content-type": "text/html" });
    headers.append("set-cookie", "x=ignored; Max-Age=900; Path=/; Domain=.slack.test; Secure");
    headers.append("set-cookie", `dbd=${b.dbd}; Max-Age=${Math.round(b.maxAgeMs / 1000)}; Path=/; Domain=.slack.test; Secure; HttpOnly; SameSite=Lax`);
    return new Response("", { status: 200, headers });
  }

  constructor() {
    this.channels.set("C0GENERAL01", { id: "C0GENERAL01", name: "general", is_channel: true, is_private: false });
    this.users.set(SELF, { id: SELF, name: "me", team_id: TEAM, profile: { display_name: "Me" } });
    this.users.set("U0ALICE0001", { id: "U0ALICE0001", name: "alice", team_id: TEAM, profile: { display_name: "Alice", status_text: "", status_emoji: "" } });
    this.users.set("U0BOB000001", { id: "U0BOB000001", name: "bob", team_id: TEAM, profile: { display_name: "Bob" } });
    this.on("usergroups.list", () => ({ ok: true, usergroups: [{ id: "S0ONCALL001", handle: "oncall", users: [SELF, "U0BOB000001"] }] }));
    this.on("chat.postMessage", (f) => {
      const ts = `${++this.postedTs}.000100`;
      const blocks = f.blocks ? { blocks: JSON.parse(f.blocks) as unknown[] } : {};
      return { ok: true, channel: f.channel, ts, message: { ts, text: f.markdown_text ?? f.text ?? "", user: SELF, ...blocks } };
    });
    this.on("chat.update", (f) => ({ ok: true, channel: f.channel, ts: f.ts }));
    this.on("client.counts", () => ({ ok: true, channels: [], mpims: [], ims: [] }));
    this.on("conversations.replies", () => ({ ok: true, messages: [], has_more: false }));
    this.on("reactions.add", () => ({ ok: true }));
  }

  on(method: string, handler: ApiHandler): this {
    this.api.set(method, handler);
    return this;
  }

  /**
   * Serves one thread (root first, then its replies) through `conversations.replies` as Slack does:
   * newest page first, oldest to newest within a page, the root repeated on every page, bounded by
   * `oldest` / `latest` / `inclusive`. `rootCounts`: whether the root uses up one of `limit`.
   */
  serveThread(messages: Array<Record<string, unknown> & { ts: string }>, opts: { rootCounts?: boolean } = {}): this {
    const [root, ...replies] = messages;
    return this.on("conversations.replies", (f) => {
      if (!messages.some((m) => m.ts === f.ts)) return { ok: false, error: "thread_not_found" };
      const inclusive = f.inclusive === "true";
      const within = replies.filter(({ ts }) => {
        if (f.latest && (inclusive ? compareTs(ts, f.latest) > 0 : compareTs(ts, f.latest) >= 0)) return false;
        if (f.oldest && (inclusive ? compareTs(ts, f.oldest) < 0 : compareTs(ts, f.oldest) <= 0)) return false;
        return !f.cursor || compareTs(ts, f.cursor.replace("before:", "")) < 0;
      });
      const page = within.slice(-Math.max(1, Number(f.limit) - (opts.rootCounts ? 1 : 0)));
      const more = within.length > page.length;
      return {
        ok: true,
        messages: [root, ...page],
        has_more: more,
        ...(more ? { response_metadata: { next_cursor: `before:${page[0]!.ts}` } } : {}),
      };
    });
  }

  callsTo(method: string): ApiCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  get socket(): FakeSocket {
    const s = this.sockets[this.sockets.length - 1];
    if (!s) throw new Error("no socket yet");
    return s;
  }

  /** Like the real fetch, rejects with the signal's reason once it aborts (handlers may hang). */
  readonly fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal;
    if (!signal) return this.handle(input, init);
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      this.handle(input, init).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  };

  private readonly handle = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

    if (url.hostname === "app.slack.test") {
      this.authCalls++;
      await new Promise((r) => setTimeout(r, 5));
      if (!this.authAlive) return new Response("", { status: 302, headers: { location: "https://slack.test/signin" } });
      return json({
        teams: { [TEAM]: { id: TEAM, name: "Test", domain: "test", url: "https://test.slack.com/", token: this.token, user_id: SELF } },
        lc: "1",
      });
    }
    if (url.hostname === "slack.test" && url.pathname === "/dbsc/RefreshSession") return this.refresh(init);
    const cookie = new Headers(init?.headers).get("cookie");
    if ((url.hostname === "edgeapi.slack.test" || url.hostname === "test.slack.com") && !this.boundOk(cookie)) {
      if (url.hostname === "test.slack.com") this.calls.push({ method: url.pathname.replace("/api/", ""), fields: {} });
      return this.boundRejection(cookie);
    }
    if (url.hostname === "edgeapi.slack.test") {
      const endpoint = url.pathname.split("/").slice(3).join("/");
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      this.edgeCalls.push({ endpoint, body });
      if (body.token !== this.token) return json({ ok: false, error: "invalid_auth" });
      const ids = Object.keys((body.updated_ids ?? {}) as Record<string, unknown>);
      const source = endpoint === "users/info" ? this.users : this.channels;
      return json({ ok: true, results: ids.map((id) => source.get(id)).filter(Boolean) });
    }
    if (url.hostname === "test.slack.com") {
      const method = url.pathname.replace("/api/", "");
      const req = new Request(url, init);
      const fd = await req.formData();
      const fields: Record<string, string> = {};
      fd.forEach((v, k) => {
        // Multipart encoding turns line breaks into CRLF; the server normalizes them back.
        fields[k] = String(v).replace(/\r\n/g, "\n");
      });
      this.calls.push({ method, fields });
      if (fields.token !== this.token) return json({ ok: false, error: "invalid_auth" });
      const handler = this.api.get(method);
      const n = (this.apiCounts.get(method) ?? 0) + 1;
      this.apiCounts.set(method, n);
      if (method === "conversations.info" && !handler) {
        const ch = this.channels.get(fields.channel ?? "");
        return ch ? json({ ok: true, channel: ch }) : json({ ok: false, error: "channel_not_found" });
      }
      if (!handler) return json({ ok: false, error: "unknown_method" });
      const result = await handler(fields, n);
      if (result instanceof Response) return result;
      return json(result);
    }
    if (url.hostname === "files.slack.com" && init?.method === "POST" && url.pathname.startsWith("/upload/")) {
      const body = await new Response(init.body as ConstructorParameters<typeof Response>[0]).text();
      this.uploads.push({ path: url.pathname, body });
      return new Response("OK", { status: this.uploadStatus(this.uploads.length) });
    }
    if (url.hostname === "files.slack.com") {
      const f = this.fileBodies.get(url.pathname);
      if (!f) return new Response("missing", { status: 404 });
      return new Response(f.body, { status: 200, headers: { "content-type": f.contentType, "content-length": String(f.body.byteLength) } });
    }
    throw new Error(`unexpected fetch ${url.toString()}`);
  };

  readonly createWebSocket = (url: string, headers: Record<string, string>): WebSocketLike => {
    const sock = new FakeSocket(url, headers);
    this.sockets.push(sock);
    if (this.gatewayDown || !this.boundOk(headers.Cookie)) {
      // The gateway accepts the socket, then rejects a device-bound session without a valid bound cookie.
      setImmediate(() => {
        sock.open();
        sock.deliver({ type: "error", error: { msg: "service not available", code: 500, source: "gatewayserver-test-1" } });
      });
      return sock;
    }
    if (this.autoHello) {
      setImmediate(() => {
        sock.open();
        const n = this.sockets.length;
        const fast = typeof this.helloFast === "function" ? this.helloFast(n) : this.helloFast;
        sock.deliver({ type: "hello", fast_reconnect: fast, start: true });
      });
    }
    return sock;
  };
}

export function makeClient(slack: FakeSlack, extra: Partial<GabrielClientOptions> = {}): GabrielClient {
  return new GabrielClient({
    auth: { cookieD: COOKIE },
    hydration: { hydrateBudgetMs: 200 },
    ...extra,
    advanced: { endpoints: ENDPOINTS, fetch: slack.fetch as typeof fetch, createWebSocket: slack.createWebSocket, startTimeoutMs: 5_000, ...extra.advanced },
  });
}

export function tick(ms = 0): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function until(cond: () => boolean, timeoutMs = 3_000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await tick(5);
  }
}

export function messageFrame(over: Record<string, unknown> = {}): RawWsFrame {
  return {
    type: "message",
    channel: "C0GENERAL01",
    user: "U0ALICE0001",
    text: "hello",
    ts: "1800000001.000100",
    event_ts: "1800000001.000100",
    ...over,
  };
}
