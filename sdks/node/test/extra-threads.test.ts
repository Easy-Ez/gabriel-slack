import { afterEach, describe, expect, it } from "vitest";
import type { ExtraThread, ExtraThreadsContext, GabrielClient } from "../src/index.js";
import type { ConnectionGapEvent, ConnectionReadyEvent } from "../src/events/types.js";
import { MemoryStateStore } from "../src/state/store.js";
import { FakeSlack, TEAM, makeClient, messageFrame, tick, until } from "./harness.js";

const CH = "C0GENERAL01";
const OLD = "1800000100.000100"; // an old thread this client never took part in
const OLD2 = "1800000200.000100";
const OLD3 = "1800000300.000100";

class SharedStore extends MemoryStateStore {
  override readonly persistent = true;
}

let clients: GabrielClient[] = [];
afterEach(async () => {
  for (const c of clients) await c.stop({ drainMs: 100 }).catch(() => {});
  clients = [];
});

type ExtraFn = (ctx: ExtraThreadsContext) => ExtraThread[] | Promise<ExtraThread[]>;

function newClient(slack: FakeSlack, extra: Parameters<typeof makeClient>[1] = {}): GabrielClient {
  const client = makeClient(slack, extra);
  clients.push(client);
  return client;
}

/**
 * Threads whose replies honour `oldest` / `inclusive=false`; `fail` makes a thread answer an error.
 * The error is not retryable, so a failure is reported at once: a transient one (`internal_error`)
 * would be retried with jittered backoff for up to ~3.5 s, longer than `until()` waits.
 * `deleted` threads are gone as a whole (root and every reply), which Slack answers `thread_not_found`.
 */
function serveThreads(slack: FakeSlack, threads: Record<string, string[]>, fail: Set<string> = new Set(), deleted: Set<string> = new Set()): void {
  slack.on("conversations.replies", (f) => {
    const root = String(f.ts);
    if (fail.has(root)) return { ok: false, error: "channel_not_found" };
    if (deleted.has(root)) return { ok: false, error: "thread_not_found" };
    const replies = threads[root] ?? [];
    const newer = replies.filter((ts) => !f.oldest || Number(ts) > Number(f.oldest));
    return {
      ok: true,
      has_more: false,
      messages: [
        { type: "message", user: "U0BOB000001", text: "root", ts: root, thread_ts: root, reply_count: replies.length },
        ...newer.map((ts) => ({ type: "message", user: "U0ALICE0001", text: `reply ${ts}`, ts, thread_ts: root })),
      ],
    };
  });
}

/** A fake Slack whose channel history is empty unless a test serves it. */
function fakeSlack(): FakeSlack {
  return new FakeSlack().on("conversations.history", () => ({ ok: true, has_more: false, messages: [] }));
}

/** Every Web API method name that writes, marks or subscribes. */
const WRITE_METHOD = /^(chat\.|subscriptions\.|reactions\.|files\.|conversations\.(mark|join|leave|open|close)|.*\.mark$)/;

async function coldReconnect(client: GabrielClient, slack: FakeSlack): Promise<void> {
  const sockets = slack.sockets.length;
  client.core.ws.markReady(false);
  slack.socket.serverClose(1006); // no fast-reconnect ticket → cold reconnect
  await until(() => slack.sockets.length === sockets + 1, 5_000, "reconnect");
}

/** A client that has seen one realtime message, so the channel has a watermark. */
async function withWatermark(slack: FakeSlack, extra: Parameters<typeof makeClient>[1] = {}) {
  const client = newClient(slack, extra);
  const log: string[] = [];
  const created: Array<{ ts: string; delivery: string; threadRoot?: string }> = [];
  const gaps: ConnectionGapEvent[] = [];
  client.on("message.created", (e) => {
    log.push(`${e.delivery}:${e.ts}`);
    created.push({ ts: e.ts, delivery: e.delivery, ...(e.thread ? { threadRoot: e.thread.rootTs } : {}) });
  });
  client.on("connection.gap", (e) => void (gaps.push(e), log.push("gap")));
  client.on("connection.ready", () => void log.push("ready"));
  await client.start();
  slack.socket.deliver(messageFrame({ ts: "1800000001.000100" }));
  await until(() => created.length === 1);
  await tick(20);
  log.length = 0;
  created.length = 0;
  return { client, log, created, gaps };
}

describe("recovery.extraThreads", () => {
  it("delivers replies of extra threads as backfill on a cold start, in timestamp order with history, before ready", async () => {
    const store = new SharedStore();
    const slack1 = fakeSlack();
    const first = newClient(slack1, { stateStore: store });
    const firstSeen: string[] = [];
    first.on("message.created", (e) => void firstSeen.push(e.ts));
    await first.start();
    slack1.socket.deliver(messageFrame({ ts: "1800000001.000100" }));
    await until(() => firstSeen.length === 1);
    await first.stop({ drainMs: 100 });

    const slack = fakeSlack();
    slack.on("client.counts", () => ({ ok: true, channels: [{ id: CH, latest: "1800000400.000100" }], mpims: [], ims: [] }));
    slack.on("conversations.history", () => ({
      ok: true,
      has_more: false,
      messages: [
        { type: "message", user: "U0BOB000001", text: "missed 2", ts: "1800000400.000100" },
        { type: "message", user: "U0BOB000001", text: "missed 1", ts: "1800000150.000100" },
      ],
    }));
    serveThreads(slack, { [OLD]: ["1800000101.000100", "1800000120.000100", "1800000450.000100"] });
    const calls: ExtraThreadsContext[] = [];
    const client = newClient(slack, {
      stateStore: store,
      recovery: {
        extraThreads: (ctx) => {
          calls.push(ctx);
          return [{ channel: CH, threadTs: OLD, after: "1800000101.000100" }];
        },
      },
    });
    const log: string[] = [];
    const gaps: ConnectionGapEvent[] = [];
    const connection: string[] = [];
    client.on("message.created", (e) => void log.push(`${e.delivery}:${e.ts}`));
    client.on("connection.gap", (e) => void (gaps.push(e), connection.push("gap")));
    client.on("connection.ready", () => void connection.push("ready"));
    await client.start();
    // Recovered as part of the gap, which is emitted before ready on the same lane.
    expect(slack.callsTo("conversations.replies")).toHaveLength(1);
    await until(() => connection.length === 2 && log.length === 4);

    expect(calls).toEqual([{ cause: "cold_resync" }]);
    expect(connection).toEqual(["gap", "ready"]);
    expect(log).toEqual(["backfill:1800000120.000100", "backfill:1800000150.000100", "backfill:1800000400.000100", "backfill:1800000450.000100"]);
    expect(slack.callsTo("conversations.replies")[0]!.fields).toMatchObject({ channel: CH, ts: OLD, oldest: "1800000101.000100", inclusive: "false" });
    expect(gaps[0]).toMatchObject({
      cause: "cold_resync",
      recovered: true,
      recoveredCount: 4,
      truncated: false,
      channelsRecovered: [CH],
      threadsRecovered: [{ channel: CH, threadTs: OLD }],
      unrecovered: [],
    });

    // One-shot and read-only: no watch, no stored thread watermark, no write request.
    expect(client.threads.watched()).toEqual([]);
    await client.stop({ drainMs: 100 });
    expect((await store.keys("gabriel:wm:")).filter((k) => k.includes(OLD))).toEqual([]);
    expect(await store.get(`gabriel:threads:${TEAM}`)).not.toContain(OLD);
    expect(slack.calls.filter((c) => WRITE_METHOD.test(c.method))).toEqual([]);
    // The channel watermark comes from channel history alone, not from the newer extra reply.
    expect(await store.get(`gabriel:wm:${TEAM}:c:${CH}`)).toBe("1800000400.000100");
  });

  it("changes nothing without the callback and is not called on fast reconnect", async () => {
    const slack = fakeSlack();
    slack.helloFast = (n) => n > 1;
    serveThreads(slack, { [OLD]: ["1800000101.000100"] });
    let called = 0;
    const { created } = await withWatermark(slack, { recovery: { extraThreads: () => (called++, [{ channel: CH, threadTs: OLD, after: OLD }]) } });
    const sockets = slack.sockets.length;
    slack.socket.serverClose(1006);
    await until(() => slack.sockets.length === sockets + 1, 5_000);
    await tick(2_300); // the reconcile after a fast reconnect runs after 2s
    expect(called).toBe(0);
    expect(slack.callsTo("conversations.replies")).toEqual([]);
    expect(created).toEqual([]);
  }, 10_000);

  it("skips threads that are already watched", async () => {
    const slack = fakeSlack();
    serveThreads(slack, { [OLD]: ["1800000101.000100"], [OLD2]: ["1800000201.000100"] });
    const { client, created, gaps } = await withWatermark(slack, {
      recovery: {
        extraThreads: () => [
          { channel: CH, threadTs: OLD, after: OLD },
          { channel: CH, threadTs: OLD2, after: OLD2 },
        ],
      },
    });
    await client.threads.watch({ channel: CH, threadTs: OLD });
    await until(() => created.length === 1);
    const before = slack.callsTo("conversations.replies").length;
    await coldReconnect(client, slack);
    await until(() => gaps.length === 1);
    const fetched = slack.callsTo("conversations.replies").slice(before).map((c) => c.fields.ts);
    expect(fetched.sort()).toEqual([OLD, OLD2]); // OLD once (as a watched thread), OLD2 once (extra)
    expect(created.map((c) => c.ts)).toEqual(["1800000101.000100", "1800000201.000100"]);
  });

  it("recovers as usual when the callback throws or times out", async () => {
    for (const extraThreads of [
      (() => {
        throw new Error("boom");
      }) as ExtraFn,
      (() => Promise.reject(new Error("boom"))) as ExtraFn,
      (() => new Promise<never>(() => {})) as ExtraFn,
    ]) {
      const slack = fakeSlack();
      slack.on("client.counts", () => ({ ok: true, channels: [{ id: CH, latest: "1800000002.000100" }], mpims: [], ims: [] }));
      slack.on("conversations.history", () => ({ ok: true, has_more: false, messages: [{ type: "message", user: "U0BOB000001", text: "missed", ts: "1800000002.000100" }] }));
      const { client, log, gaps } = await withWatermark(slack, { recovery: { extraThreads, extraThreadsTimeoutMs: 100 } });
      await coldReconnect(client, slack);
      await until(() => log.includes("ready") && log.includes("backfill:1800000002.000100"));
      expect(log.filter((l) => l !== "backfill:1800000002.000100")).toEqual(["gap", "ready"]);
      expect(gaps[0]).toMatchObject({ recovered: true, recoveredCount: 1, truncated: false, threadsRecovered: [] });
      expect(client.health().status).toBe("healthy");
      expect(slack.callsTo("conversations.replies")).toEqual([]);
    }
  });

  it("lists a thread that fails in gap.unrecovered without affecting the others", async () => {
    const slack = fakeSlack();
    serveThreads(slack, { [OLD]: ["1800000101.000100"], [OLD3]: ["1800000301.000100"] }, new Set([OLD2]));
    const { client, created, gaps } = await withWatermark(slack, {
      recovery: {
        extraThreads: async () => [
          { channel: CH, threadTs: OLD, after: OLD },
          { channel: CH, threadTs: OLD2, after: "1800000250.000100" },
          { channel: CH, threadTs: OLD3, after: OLD3 },
        ],
      },
    });
    await coldReconnect(client, slack);
    await until(() => gaps.length === 1 && created.length === 2);
    expect(created.map((c) => [c.ts, c.delivery, c.threadRoot])).toEqual([
      ["1800000101.000100", "backfill", OLD],
      ["1800000301.000100", "backfill", OLD3],
    ]);
    expect(gaps[0]).toMatchObject({
      recovered: false,
      recoveredCount: 2,
      threadsRecovered: [
        { channel: CH, threadTs: OLD },
        { channel: CH, threadTs: OLD3 },
      ],
      unrecovered: [{ channel: CH, threadTs: OLD2, fromTs: "1800000250.000100", reason: "api_error" }],
    });
  });

  it("does not count a thread deleted as a whole as unrecovered", async () => {
    const slack = fakeSlack();
    serveThreads(slack, { [OLD2]: ["1800000201.000100"] }, new Set(), new Set([OLD]));
    const { client, created, gaps } = await withWatermark(slack, {
      recovery: {
        extraThreads: () => [
          { channel: CH, threadTs: OLD, after: OLD },
          { channel: CH, threadTs: OLD2, after: OLD2 },
        ],
      },
    });
    const ready: ConnectionReadyEvent[] = [];
    client.on("connection.ready", (e) => void ready.push(e));
    await coldReconnect(client, slack);
    await until(() => ready.length === 1 && created.length === 1);
    expect(slack.callsTo("conversations.replies").map((c) => c.fields.ts)).toEqual([OLD, OLD2]);
    expect(created).toEqual([{ ts: "1800000201.000100", delivery: "backfill", threadRoot: OLD2 }]);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ recovered: true, recoveredCount: 1, truncated: false, threadsRecovered: [{ channel: CH, threadTs: OLD2 }], unrecovered: [] });
    expect(ready[0]!.degraded).toBe(false);
  });

  it("delivers the replies read before the thread was deleted as a whole", async () => {
    const slack = fakeSlack();
    slack.on("conversations.replies", (f) =>
      f.cursor
        ? { ok: false, error: "thread_not_found" }
        : {
            ok: true,
            has_more: true,
            response_metadata: { next_cursor: "page2" },
            messages: [{ type: "message", user: "U0ALICE0001", text: "reply", ts: "1800000101.000100", thread_ts: OLD }],
          },
    );
    const { client, created, gaps } = await withWatermark(slack, { recovery: { extraThreads: () => [{ channel: CH, threadTs: OLD, after: OLD }] } });
    const ready: ConnectionReadyEvent[] = [];
    client.on("connection.ready", (e) => void ready.push(e));
    await coldReconnect(client, slack);
    await until(() => ready.length === 1 && created.length === 1);
    expect(slack.callsTo("conversations.replies")).toHaveLength(2);
    expect(created.map((c) => c.ts)).toEqual(["1800000101.000100"]);
    expect(gaps[0]).toMatchObject({ recovered: true, recoveredCount: 1, threadsRecovered: [{ channel: CH, threadTs: OLD }], unrecovered: [] });
    expect(ready[0]!.degraded).toBe(false);
  });

  it("drops invalid entries and cuts the list at maxExtraThreads", async () => {
    const slack = fakeSlack();
    serveThreads(slack, { [OLD]: ["1800000101.000100"], [OLD2]: ["1800000201.000100"], [OLD3]: ["1800000301.000100"] });
    const { client, created, gaps } = await withWatermark(slack, {
      recovery: {
        maxExtraThreads: 2,
        extraThreads: () =>
          [
            { channel: "general", threadTs: OLD, after: OLD }, // not a channel ID
            { channel: CH, threadTs: "yesterday", after: OLD }, // not a timestamp
            { channel: CH, threadTs: OLD, after: 1800000100 }, // not a string
            null,
            { channel: CH, threadTs: OLD, after: OLD },
            { channel: CH, threadTs: OLD, after: OLD }, // duplicate
            { channel: CH, threadTs: OLD2, after: OLD2 },
            { channel: CH, threadTs: OLD3, after: OLD3 }, // over the limit
          ] as unknown as ExtraThread[],
      },
    });
    await coldReconnect(client, slack);
    await until(() => gaps.length === 1 && created.length === 2);
    await tick(20);
    expect(slack.callsTo("conversations.replies").map((c) => c.fields.ts)).toEqual([OLD, OLD2]);
    expect(created.map((c) => c.ts)).toEqual(["1800000101.000100", "1800000201.000100"]);
    expect(gaps[0]).toMatchObject({ truncated: true, recovered: true, recoveredCount: 2, unrecovered: [] });
  });

  it("fetches at most 3 threads at once", async () => {
    const slack = fakeSlack();
    let inflight = 0;
    let peak = 0;
    slack.on("conversations.replies", async () => {
      peak = Math.max(peak, ++inflight);
      await tick(20);
      inflight--;
      return { ok: true, has_more: false, messages: [] };
    });
    const roots = Array.from({ length: 7 }, (_, i) => `18000005${i}0.000100`);
    const { client, log } = await withWatermark(slack, { recovery: { extraThreads: () => roots.map((threadTs) => ({ channel: CH, threadTs, after: threadTs })) } });
    await coldReconnect(client, slack);
    await until(() => log.includes("ready"));
    expect(slack.callsTo("conversations.replies")).toHaveLength(7);
    expect(peak).toBe(3);
  });

  it("delivers a reply that also arrives in realtime only once", async () => {
    const slack = fakeSlack();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    slack.on("conversations.replies", async (f) => {
      await gate;
      return {
        ok: true,
        has_more: false,
        messages: [
          { type: "message", user: "U0BOB000001", text: "root", ts: OLD, thread_ts: OLD },
          { type: "message", user: "U0ALICE0001", text: "reply", ts: "1800000101.000100", thread_ts: OLD },
          { type: "message", user: "U0ALICE0001", text: "reply", ts: "1800000102.000100", thread_ts: OLD },
        ].filter((m) => Number(m.ts) > Number(f.oldest)),
      };
    });
    const { client, created, log } = await withWatermark(slack, { recovery: { extraThreads: () => [{ channel: CH, threadTs: OLD, after: OLD }] } });
    await coldReconnect(client, slack);
    await until(() => slack.callsTo("conversations.replies").length === 1);
    // Arrives in realtime while the thread is being read: buffered, then de-duplicated.
    slack.socket.deliver(messageFrame({ ts: "1800000102.000100", event_ts: "1800000102.000100", thread_ts: OLD, text: "reply" }));
    await tick(20);
    release();
    await until(() => log.includes("ready"));
    await tick(50);
    expect(created.map((c) => c.ts)).toEqual(["1800000101.000100", "1800000102.000100"]);

    // Delivered in realtime after the recovery: still once.
    slack.socket.deliver(messageFrame({ ts: "1800000101.000100", event_ts: "1800000101.000100", thread_ts: OLD, text: "reply" }));
    await tick(50);
    expect(created).toHaveLength(2);
  });
});
