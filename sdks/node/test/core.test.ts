import { afterEach, describe, expect, it } from "vitest";
import { GabrielCore } from "../src/core/core.js";
import { describeNonJson, isSafeToRetry } from "../src/core/http.js";
import { transportDetail, type GabrielError } from "../src/errors.js";
import { FIRST_SEQ_ID } from "../src/core/ws.js";
import { DEFAULT_CLIENT_METADATA, apiHeaders, resolveMetadata } from "../src/core/metadata.js";
import { COOKIE, ENDPOINTS, FakeSlack, TEAM, tick, until } from "./harness.js";

function makeCore(slack: FakeSlack) {
  return new GabrielCore({
    auth: { cookieD: COOKIE },
    endpoints: ENDPOINTS,
    fetch: slack.fetch as typeof fetch,
    createWebSocket: slack.createWebSocket,
    maxHttpRetries: 2,
  });
}

let cores: GabrielCore[] = [];
afterEach(() => {
  for (const c of cores) c.disconnect();
  cores = [];
});

describe("auth + http", () => {
  it("derives the workspace session from the cookie alone", async () => {
    const slack = new FakeSlack();
    const core = makeCore(slack);
    const session = await core.initialize();
    expect(session.teamId).toBe(TEAM);
    expect(session.apiBase).toBe("https://test.slack.com/");
    expect(slack.authCalls).toBe(1);
  });

  it("collapses 20 concurrent invalid_auth failures into one token exchange and replays", async () => {
    const slack = new FakeSlack();
    slack.on("auth.test", () => ({ ok: true }));
    const core = makeCore(slack);
    await core.initialize();
    slack.token = "xoxc-rotated-2";
    const results = await Promise.all(Array.from({ length: 20 }, () => core.callWebApi("auth.test")));
    expect(results.every((r) => r.ok === true)).toBe(true);
    expect(slack.authCalls).toBe(2); // initial + exactly one refresh
  });

  it("enters AUTH_DEAD when the cookie is no longer signed in", async () => {
    const slack = new FakeSlack();
    slack.on("auth.test", () => ({ ok: true }));
    const core = makeCore(slack);
    await core.initialize();
    const dead: string[] = [];
    core.onAuthEvent((e) => dead.push(e.type));
    slack.token = "xoxc-rotated-3";
    slack.authAlive = false;
    await expect(core.callWebApi("auth.test")).rejects.toMatchObject({ code: "AUTH_DEAD" });
    expect(core.authManager.state).toBe("AUTH_DEAD");
    expect(dead).toEqual(["dead"]);
    await expect(core.callWebApi("auth.test")).rejects.toMatchObject({ code: "AUTH_DEAD" });
  });

  it("does not treat an outdated User-Agent rejection as a dead session", async () => {
    const slack = new FakeSlack();
    const orig = slack.fetch;
    (slack as { fetch: typeof slack.fetch }).fetch = async (input, init) =>
      String(input).includes("app.slack.test") ? new Response("Sorry, this browser is not supported", { status: 403 }) : orig(input, init);
    const core = makeCore(slack);
    await expect(core.initialize()).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(core.authManager.state).not.toBe("AUTH_DEAD");
  });

  it("shares a 429 cool-down per method and retries", async () => {
    const slack = new FakeSlack();
    slack.on("conversations.history", (_f, n) =>
      n === 1 ? new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 429, headers: { "retry-after": "1" } }) : { ok: true, messages: [] },
    );
    const core = makeCore(slack);
    await core.initialize();
    const started = Date.now();
    const res = await core.callWebApi("conversations.history", { channel: "C0GENERAL01" });
    expect(res.ok).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  it("keeps the longest cool-down when concurrent calls of one method are rate limited", async () => {
    const slack = new FakeSlack();
    const sent: number[] = [];
    slack.on("conversations.history", async (_f, n) => {
      sent.push(Date.now());
      await new Promise((r) => setTimeout(r, n === 1 ? 50 : 10));
      // The slower call's Retry-After (1 s) arrives after the other's (2 s): it must not shorten it.
      if (n <= 2) return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 429, headers: { "retry-after": n === 1 ? "1" : "2" } });
      return { ok: true, messages: [] };
    });
    const core = makeCore(slack);
    await core.initialize();
    const started = Date.now();
    const res = await Promise.all([core.callWebApi("conversations.history", { channel: "C0GENERAL01" }), core.callWebApi("conversations.history", { channel: "C0RANDOM001" })]);
    expect(res.map((r) => r.ok)).toEqual([true, true]);
    expect(sent).toHaveLength(4);
    for (const at of sent.slice(2)) expect(at - started).toBeGreaterThanOrEqual(1_900);
  });

  it("lists every failed attempt once retries are exhausted", async () => {
    const slack = new FakeSlack();
    slack.on("conversations.history", () => new Response("oops", { status: 503 }));
    slack.on("conversations.replies", () => new Promise(() => {}));
    const core = makeCore(slack);
    await core.initialize();
    const busy = (await core.callWebApi("conversations.history", {}).catch((e: unknown) => e)) as GabrielError;
    expect(busy.code).toBe("SERVER_ERROR");
    expect(busy.message).toMatch(/^conversations\.history: HTTP 503 \(3 attempts: #1 server_error HTTP 503 after \d+\.\ds; #2 .*; #3 .*\)$/);
    expect(busy.attempts?.map((a) => a.outcome)).toEqual(["server_error", "server_error", "server_error"]);
    const slow = (await core.callWebApi("conversations.replies", {}, { timeoutMs: 50 }).catch((e: unknown) => e)) as GabrielError;
    expect(slow.code).toBe("NETWORK_TIMEOUT");
    expect(slow.message).toMatch(/^conversations\.replies: request timed out \(3 attempts: #1 timeout after 0\.\ds;/);
    expect(slow.attempts?.map((a) => [a.outcome, a.detail])).toEqual([["timeout", undefined], ["timeout", undefined], ["timeout", undefined]]);
  });

  it("retries a body that is not a JSON object and says what came back instead", async () => {
    const slack = new FakeSlack();
    const html = () => new Response("<html>sign in</html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    slack.on("conversations.history", (_f, n) => (n === 1 ? html() : { ok: true, messages: [] }));
    slack.on("conversations.replies", () => new Response(null, { status: 302, headers: { location: "https://test.slack.com/signin?redir=%2Fapi%2Fx" } }));
    slack.on("chat.delete", () => html());
    slack.on("users.prefs.get", () => new Response("null", { status: 200, headers: { "content-type": "application/json" } }));
    const core = makeCore(slack);
    await core.initialize();

    await expect(core.callWebApi("conversations.history", {})).resolves.toMatchObject({ ok: true });
    expect(slack.callsTo("conversations.history")).toHaveLength(2);

    const redirected = (await core.callWebApi("conversations.replies", {}).catch((e: unknown) => e)) as GabrielError;
    expect(redirected.code).toBe("SERVER_ERROR");
    expect(redirected.message).toMatch(/^conversations\.replies: HTTP 302 with a non-JSON body \(no content-type, location \/signin, 0 bytes\) \(3 attempts: #1 server_error HTTP 302 non-JSON: /);
    expect(redirected.message).not.toContain("redir");

    const once = (await core.callWebApi("chat.delete", { channel: "C0GENERAL01", ts: "1.1" }).catch((e: unknown) => e)) as GabrielError;
    expect(once.message).toBe("chat.delete: HTTP 200 with a non-JSON body (text/html, 20 bytes)");
    expect(slack.callsTo("chat.delete")).toHaveLength(1);

    await expect(core.callWebApi("users.prefs.get", {})).rejects.toMatchObject({ code: "SERVER_ERROR", message: expect.stringMatching(/HTTP 200 with a non-JSON body \(application\/json, 4 bytes\)/) });
  });

  it("names where a followed redirect landed, path only", () => {
    const landed = (url: string) => {
      const resp = new Response("<html/>", { status: 200, headers: { "content-type": "text/html" } });
      Object.defineProperty(resp, "redirected", { value: true });
      Object.defineProperty(resp, "url", { value: url });
      return resp;
    };
    expect(describeNonJson(landed("https://test.slack.com/signin?redir=%2Fapi"), "https://test.slack.com/api/conversations.open?_x_id=1", 7)).toBe(
      "text/html, redirected to /signin, 7 bytes",
    );
    expect(describeNonJson(landed("https://captive.example/login?token=x"), "https://test.slack.com/api/conversations.open", 7)).toBe(
      "text/html, redirected to /login on another host, 7 bytes",
    );
  });

  it("retries conversations.open, which only opens or returns a conversation", async () => {
    const slack = new FakeSlack();
    slack.on("conversations.open", (_f, n) => (n === 1 ? new Promise(() => {}) : { ok: true, channel: { id: "D0ALICE0001" } }));
    const core = makeCore(slack);
    await core.initialize();
    await expect(core.callWebApi("conversations.open", { users: "U0ALICE0001" }, { timeoutMs: 50 })).resolves.toMatchObject({ channel: { id: "D0ALICE0001" } });
    expect(slack.callsTo("conversations.open")).toHaveLength(2);
    expect(isSafeToRetry("conversations.open", {})).toBe(true);
  });

  it("reports a transport error code from the cause chain, never its message", () => {
    const reset = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect to your-workspace.slack.com failed"), { code: "ECONNRESET" }) });
    expect(transportDetail(reset)).toBe("ECONNRESET");
    expect(transportDetail(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("x"), { name: "ConnectTimeoutError" }) }))).toBe("ConnectTimeoutError");
    expect(transportDetail("not an error")).toBeUndefined();
  });

  it("does not retry non-idempotent writes on server errors", async () => {
    const slack = new FakeSlack();
    slack.on("chat.delete", () => new Response("oops", { status: 502 }));
    const core = makeCore(slack);
    await core.initialize();
    await expect(core.callWebApi("chat.delete", { channel: "C0GENERAL01", ts: "1.1" })).rejects.toMatchObject({ code: "SERVER_ERROR" });
    expect(slack.callsTo("chat.delete")).toHaveLength(1);
  });

  it("rejects a workspace value that would redirect credentials", async () => {
    const slack = new FakeSlack();
    const core = new GabrielCore({
      auth: { cookieD: COOKIE, token: "xoxc-test-token-1", workspace: "evil.example#" },
      endpoints: ENDPOINTS,
      fetch: slack.fetch as typeof fetch,
      createWebSocket: slack.createWebSocket,
    });
    await expect(core.initialize()).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("refuses to send credentials to non-Slack hosts", async () => {
    const slack = new FakeSlack();
    const core = makeCore(slack);
    await core.initialize();
    await expect(core.http.fetchAuthenticated("https://evil.example.com/x", { method: "GET" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });
});

describe("request shape of the web client", () => {
  it("sends its query, form, headers and handshake, and counts retries", async () => {
    const slack = new FakeSlack();
    slack.on("client.counts", (_f, n) => (n === 1 ? new Response("", { status: 502 }) : { ok: true }));
    const seen: Array<{ url: URL; headers: Headers }> = [];
    const core = new GabrielCore({
      auth: { cookieD: COOKIE },
      endpoints: ENDPOINTS,
      fetch: ((url: string, init?: RequestInit) => {
        seen.push({ url: new URL(url), headers: new Headers(init?.headers) });
        return slack.fetch(url, init);
      }) as typeof fetch,
      createWebSocket: slack.createWebSocket,
    });
    cores.push(core);
    await core.connect();
    await until(() => core.ws.isConnected());
    seen.length = 0;
    await core.callWebApi("client.counts");
    await core.callWebApi("reactions.add", {}, { reason: "unit-test" });
    await core.callEdgeApi("users/info", { updated_ids: {} });
    const [first, second, , edge] = seen as [(typeof seen)[0], (typeof seen)[0], unknown, (typeof seen)[0]];
    expect([...first.url.searchParams.keys()]).toEqual([
      "_x_id", "_x_gantry", "_x_desktop_ia", "_x_ia_version", "slack_route", "_x_version_ts", "_x_background", "_x_frontend_build_type", "_x_num_retries",
    ]);
    expect(first.url.searchParams.get("_x_id")).toMatch(new RegExp(`^${DEFAULT_CLIENT_METADATA.buildId}-\\d+\\.\\d{3}$`));
    expect(first.url.searchParams.get("_x_version_ts")).toBe(DEFAULT_CLIENT_METADATA.agentVersion);
    expect([first, second].map((r) => r.url.searchParams.get("_x_num_retries"))).toEqual(["0", "1"]);
    expect(Object.keys(slack.callsTo("client.counts")[1]!.fields)).toEqual(["token", "_x_mode", "_x_app_name", "_x_sonic"]);
    expect(Object.keys(slack.callsTo("reactions.add")[0]!.fields)).toEqual(["token", "_x_reason", "_x_mode", "_x_app_name", "_x_sonic"]);
    expect(edge.headers.get("content-type")).toBe("text/plain;charset=UTF-8");
    for (const { headers } of [first, edge]) {
      expect(headers.get("sec-fetch-site")).toBe("same-site");
      expect(headers.get("sec-ch-ua")).toContain('v="158"');
      expect(headers.get("user-agent")).toContain("Chrome/158.");
    }
    const handshake = Object.keys(slack.socket.headers).map((h) => h.toLowerCase());
    expect(handshake).toEqual(expect.arrayContaining(["cache-control", "pragma", "accept-language"]));
    expect(handshake.filter((h) => h.startsWith("sec-"))).toEqual([]);
  });

  it("does not mix two browsers or builds when metadata is overridden", () => {
    const m = resolveMetadata({ userAgent: "Mozilla/5.0 Test" });
    expect(m.buildId).toBe(DEFAULT_CLIENT_METADATA.buildId);
    expect(Object.keys(apiHeaders(m, "d=x")).filter((h) => /^sec-ch-ua/i.test(h))).toEqual([]);
    expect(resolveMetadata({ agentVersion: "1" }).buildId).toBeUndefined();
    expect(resolveMetadata({ agentVersion: "1", buildId: "abcd1234" }).buildId).toBe("abcd1234");
    expect(resolveMetadata()).toEqual(DEFAULT_CLIENT_METADATA);
  });
});

describe("websocket lifecycle", () => {
  it("connects with cookie headers, handshake params, and correlates reply_to from 16385", async () => {
    const slack = new FakeSlack();
    const core = makeCore(slack);
    cores.push(core);
    await core.connect();
    await until(() => core.ws.state === "RESYNCING" || core.ws.state === "READY");
    const sock = slack.socket;
    expect(sock.headers.Cookie).toBe(`d=${COOKIE}`);
    const url = new URL(sock.url);
    expect(url.searchParams.get("batch_presence_aware")).toBe("1");
    expect(url.searchParams.get("flannel")).toBe("3");
    expect(url.searchParams.get("gateway_server")).toBe(`${TEAM}-1`);
    const p = core.sendWsCommand({ type: "subscription_update", subtype: "user_change_subscribe_request", ids: ["U0ALICE0001"] });
    const sent = sock.sent.at(-1)!;
    expect(sent.id).toBe(FIRST_SEQ_ID);
    sock.deliver({ ok: true, reply_to: sent.id, type: "subscription_update" });
    await expect(p).resolves.toMatchObject({ reply_to: FIRST_SEQ_ID });
  });

  it("rejects every pending command immediately when the socket closes", async () => {
    const slack = new FakeSlack();
    const core = makeCore(slack);
    cores.push(core);
    await core.connect();
    await until(() => core.ws.isConnected());
    const pending = [core.sendWsCommand({ type: "a" }), core.sendWsCommand({ type: "b" })];
    slack.socket.serverClose(1006);
    for (const p of pending) await expect(p).rejects.toMatchObject({ code: "SOCKET_CLOSED" });
  });

  it("uses the reconnect_url fast path after a drop and the cold path after a fast failure", async () => {
    const slack = new FakeSlack();
    const core = makeCore(slack);
    cores.push(core);
    await core.connect();
    await until(() => core.ws.isConnected());
    slack.socket.deliver({ type: "reconnect_url", url: "wss://ws.slack.test/?frt=TICKET" });
    core.ws.markReady(false);
    slack.socket.serverClose(1006);
    await until(() => slack.sockets.length === 2);
    expect(slack.sockets[1]!.url).toContain("frt=TICKET");
    await until(() => core.ws.isConnected());
    core.ws.markReady(false);
    // Fast connection fails before hello → ticket discarded → next attempt is cold.
    slack.autoHello = false;
    slack.socket.serverClose(1006);
    await until(() => slack.sockets.length === 3);
    slack.sockets[2]!.serverClose(1006); // failed before hello
    await until(() => slack.sockets.length === 4, 5_000);
    expect(slack.sockets[3]!.url).not.toContain("frt=");
  });

  it("closes with 4104 on goodbye and reconnects", async () => {
    const slack = new FakeSlack();
    const core = makeCore(slack);
    cores.push(core);
    await core.connect();
    await until(() => core.ws.isConnected());
    core.ws.markReady(false);
    const first = slack.socket;
    first.deliver({ type: "goodbye" });
    await until(() => slack.sockets.length === 2);
    expect(first.closedWith).toBe(4104);
  });

  it("reports unknown frame types once as protocol drift", async () => {
    const slack = new FakeSlack();
    const core = makeCore(slack);
    cores.push(core);
    const drift: string[] = [];
    core.onProtocolDrift((d) => drift.push(d.unknownType));
    await core.connect();
    await until(() => core.ws.isConnected());
    slack.socket.deliver({ type: "brand_new_event" });
    slack.socket.deliver({ type: "brand_new_event" });
    await tick(5);
    expect(drift).toEqual(["brand_new_event"]);
  });
});
