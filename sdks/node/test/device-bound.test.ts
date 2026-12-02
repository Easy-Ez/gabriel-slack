import { afterEach, describe, expect, it } from "vitest";
import { createPublicKey, verify } from "node:crypto";
import { BOUND_COOKIE_REFRESH_LEAD_MS, type AuthEvent } from "../src/core/auth.js";
import { GabrielCore } from "../src/core/core.js";
import { generateSessionKey, parseChallenge, parseRegistration, refreshSession, setCookies, signProof, type DeviceBoundSession } from "../src/core/dbsc.js";
import { parseCurlForSession } from "../src/cli/session-store.js";
import { scrubSecrets } from "../src/util/redact.js";
import { COOKIE, ENDPOINTS, FakeSlack, until } from "./harness.js";

const REFRESH_URL = "https://slack.test/dbsc/RefreshSession";

function publicOf(jwk: ReturnType<typeof generateSessionKey>) {
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
}

/** A session this client registered: it holds the key. */
function boundSession(slack: FakeSlack, opts: { ttlMs?: number; maxAgeMs?: number; refreshStatus?: number; clientExpiresAt?: number } = {}): DeviceBoundSession {
  const privateKey = generateSessionKey();
  const cookie = slack.bind(publicOf(privateKey), opts);
  return { sessionId: "1234567890", refreshUrl: REFRESH_URL, privateKey, cookies: [{ ...cookie, ...(opts.clientExpiresAt !== undefined ? { expiresAt: opts.clientExpiresAt } : {}) }] };
}

let cores: GabrielCore[] = [];
function makeCore(slack: FakeSlack, deviceBoundSession?: DeviceBoundSession): GabrielCore {
  const core = new GabrielCore({
    auth: { cookieD: COOKIE, ...(deviceBoundSession ? { deviceBoundSession } : {}) },
    endpoints: ENDPOINTS,
    fetch: slack.fetch as typeof fetch,
    createWebSocket: slack.createWebSocket,
    maxHttpRetries: 1,
  });
  cores.push(core);
  return core;
}
afterEach(() => {
  for (const c of cores) c.disconnect();
  cores = [];
});

function events(core: GabrielCore): AuthEvent[] {
  const out: AuthEvent[] = [];
  core.onAuthEvent((e) => out.push(e));
  return out;
}

describe("DBSC protocol helpers", () => {
  it("parses Slack's registration header (URL-encoded path) and ignores incomplete members", () => {
    const regs = parseRegistration('(ES256 RS256); path="https%3A%2F%2Fslack.com%2Fdbsc%2FStartSession"; challenge="abc", (ES256); challenge="no-path"', "https://slack.com/");
    expect(regs).toEqual([{ algorithms: ["ES256", "RS256"], url: "https://slack.com/dbsc/StartSession", challenge: "abc" }]);
    expect(parseRegistration('(ES256); path="/dbsc/StartSession"; challenge="c"; authorization="tok"', "https://slack.com/x")[0]).toMatchObject({
      url: "https://slack.com/dbsc/StartSession",
      authorization: "tok",
    });
  });

  it("parses a challenge with its session id", () => {
    expect(parseChallenge('"c-1";id="1234"')).toEqual({ challenge: "c-1", sessionId: "1234" });
    expect(parseChallenge('"c-2"')).toEqual({ challenge: "c-2" });
    expect(parseChallenge("garbage")).toBeUndefined();
  });

  it("reads Set-Cookie expiry from Max-Age or Expires and marks deletions", () => {
    const h = new Headers();
    h.append("set-cookie", "dbd=v1; Max-Age=60; Path=/");
    h.append("set-cookie", "x=v2; Expires=Wed, 01 Jan 2031 00:00:00 GMT");
    h.append("set-cookie", "gone=v3; Max-Age=0");
    const now = 1_000_000;
    expect(setCookies(h, now)).toEqual([
      { name: "dbd", value: "v1", expiresAt: now + 60_000 },
      { name: "x", value: "v2", expiresAt: Date.parse("Wed, 01 Jan 2031 00:00:00 GMT") },
      { name: "gone", value: "", expiresAt: now },
    ]);
  });

  it("signs an ES256 dbsc+jwt proof that verifies with the public key", () => {
    const key = generateSessionKey();
    const jwt = signProof(key, "challenge-x", { includeKey: true });
    const [h, p, sig] = jwt.split(".");
    const header = JSON.parse(Buffer.from(h!, "base64url").toString());
    expect(header).toEqual({ alg: "ES256", typ: "dbsc+jwt", jwk: publicOf(key) });
    expect(JSON.parse(Buffer.from(p!, "base64url").toString())).toEqual({ jti: "challenge-x" });
    const ok = verify("sha256", Buffer.from(`${h}.${p}`), { key: createPublicKey({ key: publicOf(key), format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(sig!, "base64url"));
    expect(ok).toBe(true);
    expect(JSON.parse(Buffer.from(signProof(key, "c").split(".")[0]!, "base64url").toString())).not.toHaveProperty("jwk");
  });

  it("scrubs the bound cookie from free text", () => {
    expect(scrubSecrets("Cookie: d=xoxd-abc; dbd=secret-bound-value")).not.toContain("secret-bound-value");
  });

  it("imports d and dbd from a copied cURL command", () => {
    const curl = `curl 'https://your-workspace.slack.com/api/auth.test' -H 'cookie: b=1; d=${COOKIE}; dbd=bound-123; x=2'`;
    expect(parseCurlForSession(curl)).toEqual({ cookieD: COOKIE, deviceBoundSession: { cookies: [{ name: "dbd", value: "bound-123" }] } });
    expect(parseCurlForSession(`curl 'https://x.slack.com/' -b 'd=${COOKIE}'`)).toEqual({ cookieD: COOKIE });
  });
});

describe("device-bound sessions: HTTP (spec §3.1)", () => {
  it("leaves an ordinary session unchanged: only d is sent", async () => {
    const slack = new FakeSlack();
    slack.on("auth.test", () => ({ ok: true }));
    const core = makeCore(slack);
    await core.initialize();
    expect(core.authManager.deviceBound).toBe(false);
    expect(core.authManager.cookieHeader()).toBe(`d=${COOKIE}`);
    await expect(core.callWebApi("auth.test")).resolves.toMatchObject({ ok: true });
  });

  it("sends the bound cookie with d", async () => {
    const slack = new FakeSlack();
    slack.on("auth.test", () => ({ ok: true }));
    const core = makeCore(slack, boundSession(slack));
    await core.initialize();
    expect(core.authManager.cookieHeader()).toBe(`d=${COOKIE}; dbd=dbd-value-0`);
    await expect(core.callWebApi("auth.test")).resolves.toMatchObject({ ok: true });
    expect(slack.binding!.refreshes).toBe(0);
  });

  it("renews a rejected bound cookie with a signed challenge and replays the request", async () => {
    const slack = new FakeSlack();
    slack.on("auth.test", () => ({ ok: true }));
    const core = makeCore(slack, boundSession(slack));
    await core.initialize();
    const seen = events(core);
    slack.binding!.expiresAt = Date.now() - 1; // Slack stopped accepting the cookie before the client expected

    await expect(core.callWebApi("auth.test")).resolves.toMatchObject({ ok: true });
    expect(slack.binding!.refreshes).toBe(1);
    // Standard DBSC: the challenge came from the refresh endpoint, not from a request without dbd.
    expect(slack.binding!.apiChallenges).toBe(0);
    expect(core.authManager.cookieHeader()).toBe(`d=${COOKIE}; dbd=dbd-value-1`);
    expect(seen).toEqual([expect.objectContaining({ type: "refreshed", trigger: "device_bound_session" })]);
  });

  it("falls back to a challenge from auth.test when the refresh endpoint does not give one", async () => {
    const slack = new FakeSlack();
    slack.on("auth.test", () => ({ ok: true }));
    const core = makeCore(slack, boundSession(slack));
    await core.initialize();
    slack.binding!.unprovenRefresh = "400";
    slack.binding!.expiresAt = Date.now() - 1;
    await expect(core.callWebApi("auth.test")).resolves.toMatchObject({ ok: true });
    expect(slack.binding!.refreshes).toBe(1);
    expect(slack.binding!.apiChallenges).toBe(1);
  });

  it("signs the fresh challenge once when the one it signed was stale", async () => {
    const slack = new FakeSlack();
    const bound = boundSession(slack);
    const renewed = await refreshSession({ fetch: slack.fetch as typeof fetch, userAgent: "test-agent" }, bound, `d=${COOKIE}`, "stale-challenge");
    expect(renewed.cookies[0]!.value).toBe("dbd-value-1");
  });

  it("collapses concurrent rejections into one renewal", async () => {
    const slack = new FakeSlack();
    slack.on("auth.test", () => ({ ok: true }));
    const core = makeCore(slack, boundSession(slack));
    await core.initialize();
    slack.binding!.expiresAt = Date.now() - 1;
    const results = await Promise.all(Array.from({ length: 10 }, () => core.callWebApi("auth.test")));
    expect(results.every((r) => r.ok === true)).toBe(true);
    expect(slack.binding!.refreshes).toBe(1);
  });

  it("renews an expired bound cookie before the first request", async () => {
    const slack = new FakeSlack();
    slack.on("auth.test", () => ({ ok: true }));
    const core = makeCore(slack, boundSession(slack, { ttlMs: -1, clientExpiresAt: Date.now() - 1 }));
    await core.initialize();
    expect(slack.binding!.refreshes).toBe(1);
    await expect(core.callWebApi("auth.test")).resolves.toMatchObject({ ok: true });
  });

  it("renews the bound cookie ahead of its expiry", async () => {
    const slack = new FakeSlack();
    const ttlMs = BOUND_COOKIE_REFRESH_LEAD_MS + 1_100;
    const core = makeCore(slack, boundSession(slack, { ttlMs, clientExpiresAt: Date.now() + ttlMs }));
    await core.initialize();
    expect(slack.binding!.refreshes).toBe(0);
    await until(() => slack.binding!.refreshes === 1, 3_000, "scheduled renewal");
    expect(slack.binding!.apiChallenges).toBe(0);
    expect(core.authManager.boundCookieExpiresAt).toBeGreaterThan(Date.now() + 1_000_000);
  });

  it("fails with AUTH_DEAD when Slack demands a bound cookie the client never registered", async () => {
    const slack = new FakeSlack();
    slack.on("auth.test", () => ({ ok: true }));
    const core = makeCore(slack);
    await core.initialize();
    const seen = events(core);
    slack.bind(undefined); // bound by a browser, whose key this client lacks

    const err = await core.callWebApi("auth.test").catch((e: unknown) => e as { code: string; message: string });
    expect(err).toMatchObject({ code: "AUTH_DEAD" });
    expect(err.message).toContain("gabriel auth login");
    expect(err.message).not.toContain(COOKIE);
    expect(seen).toEqual([expect.objectContaining({ type: "dead", reason: "device_bound_elsewhere" })]);
  });

  it("fails with AUTH_DEAD once an imported bound cookie (no key) expires", async () => {
    const slack = new FakeSlack();
    slack.on("auth.test", () => ({ ok: true }));
    const cookie = slack.bind(undefined);
    const core = makeCore(slack, { cookies: [cookie] });
    await core.initialize();
    await expect(core.callWebApi("auth.test")).resolves.toMatchObject({ ok: true });
    const seen = events(core);
    slack.binding!.expiresAt = Date.now() - 1;
    await expect(core.callWebApi("auth.test")).rejects.toMatchObject({ code: "AUTH_DEAD" });
    expect(seen).toEqual([expect.objectContaining({ type: "dead", reason: "device_bound_session_expired" })]);
  });

  it("keeps using an imported bound cookie that is about to expire until Slack rejects it", async () => {
    const slack = new FakeSlack();
    const cookie = slack.bind(undefined);
    const core = makeCore(slack, { cookies: [{ ...cookie, expiresAt: Date.now() + 60_000 }] });
    await core.connect();
    await until(() => core.wsState === "RESYNCING", 2_000, "hello");
    expect(core.authManager.state).toBe("VALID");
  });

  it("fails with AUTH_DEAD when the renewal is refused", async () => {
    const slack = new FakeSlack();
    slack.on("auth.test", () => ({ ok: true }));
    const core = makeCore(slack, boundSession(slack, { refreshStatus: 401 }));
    await core.initialize();
    const seen = events(core);
    slack.binding!.expiresAt = Date.now() - 1;
    await expect(core.callWebApi("auth.test")).rejects.toMatchObject({ code: "AUTH_DEAD" });
    expect(core.authManager.state).toBe("AUTH_DEAD");
    expect(seen).toEqual([expect.objectContaining({ type: "dead", reason: "device_bound_refresh_rejected" })]);
  });

  it("keeps the session alive when the renewal hits a server error", async () => {
    const slack = new FakeSlack();
    slack.on("auth.test", () => ({ ok: true }));
    const core = makeCore(slack, boundSession(slack, { refreshStatus: 503 }));
    await core.initialize();
    slack.binding!.expiresAt = Date.now() - 1;
    await expect(core.callWebApi("auth.test")).rejects.toMatchObject({ code: "SERVER_ERROR" });
    expect(core.authManager.state).toBe("VALID");
    slack.binding!.refreshStatus = 200;
    await expect(core.callWebApi("auth.test")).resolves.toMatchObject({ ok: true });
  });

  it("never sends credentials to a refresh URL outside https Slack hosts", async () => {
    const slack = new FakeSlack();
    slack.on("auth.test", () => ({ ok: true }));
    const bound = boundSession(slack);
    const core = makeCore(slack, { ...bound, refreshUrl: "https://evil.example/dbsc/RefreshSession" });
    await core.initialize();
    slack.binding!.expiresAt = Date.now() - 1;
    await expect(core.callWebApi("auth.test")).rejects.toMatchObject({ code: "AUTH_DEAD" });
    expect(slack.binding!.refreshes).toBe(0);
  });

  it("refuses a malformed device-bound session option", () => {
    const slack = new FakeSlack();
    expect(() => makeCore(slack, { cookies: [] })).toThrow(/bound cookie/);
  });
});

describe("device-bound sessions: WebSocket (spec §5)", () => {
  it("sends the bound cookie on the handshake", async () => {
    const slack = new FakeSlack();
    const core = makeCore(slack, boundSession(slack));
    await core.connect();
    await until(() => core.wsState === "RESYNCING", 2_000, "hello");
    expect(slack.socket.headers.Cookie).toBe(`d=${COOKIE}; dbd=dbd-value-0`);
  });

  it("renews the bound cookie after the gateway rejects it, then connects", async () => {
    const slack = new FakeSlack();
    slack.on("auth.test", () => ({ ok: true }));
    const core = makeCore(slack, boundSession(slack));
    await core.initialize();
    slack.binding!.expiresAt = Date.now() - 1;
    await core.connect();
    await until(() => core.wsState === "RESYNCING", 3_000, "hello after renewal");
    expect(slack.binding!.refreshes).toBe(1);
    expect(slack.sockets).toHaveLength(2);
    expect(slack.socket.headers.Cookie).toContain("dbd=dbd-value-1");
  });

  it("renews a bound cookie that is about to expire before opening the socket", async () => {
    const slack = new FakeSlack();
    const core = makeCore(slack, boundSession(slack));
    await core.initialize();
    // The client believes the cookie expires within the refresh lead.
    (core.authManager as unknown as { binding: DeviceBoundSession }).binding.cookies[0]!.expiresAt = Date.now() + 1_000;
    await core.connect();
    await until(() => core.wsState === "RESYNCING", 3_000, "hello");
    expect(slack.binding!.refreshes).toBe(1);
    expect(slack.sockets).toHaveLength(1);
  });

  it("stops with AUTH_DEAD when the session was bound by a browser", async () => {
    const slack = new FakeSlack();
    slack.on("auth.test", () => ({ ok: true }));
    const core = makeCore(slack);
    await core.initialize();
    slack.bind(undefined);
    await core.connect();
    await until(() => core.wsState === "AUTH_DEAD", 3_000, "AUTH_DEAD");
  });

  it("treats `service not available` on an ordinary session as an outage (backoff, no auth change)", async () => {
    const slack = new FakeSlack();
    slack.on("auth.test", () => ({ ok: true }));
    slack.gatewayDown = true;
    const core = makeCore(slack);
    await core.connect();
    await until(() => core.wsState === "BACKOFF", 3_000, "backoff");
    expect(core.authManager.state).toBe("VALID");
  });
});
