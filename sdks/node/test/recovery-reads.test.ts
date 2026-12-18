import { afterEach, describe, expect, it } from "vitest";
import type { ExtraThread, GabrielClient, RecoveryOptions } from "../src/index.js";
import type { ConnectionGapEvent } from "../src/events/types.js";
import { MemoryStateStore } from "../src/state/store.js";
import { WatermarkTracker, createReadGate, normalizeMaxAge, normalizeRecoveryConcurrency } from "../src/client/recovery.js";
import { batchMessageIds } from "../src/client/apis.js";
import { silentLogger } from "../src/util/logger.js";
import { FakeSlack, TEAM, makeClient, tick, until } from "./harness.js";

class SharedStore extends MemoryStateStore {
  override readonly persistent = true;
}

let clients: GabrielClient[] = [];
afterEach(async () => {
  for (const c of clients) await c.stop({ drainMs: 100 }).catch(() => {});
  clients = [];
});

const WM = "1800000000.000100";
const ch = (i: number) => `C0CHAN${String(i).padStart(5, "0")}`;
const root = (i: number) => `18000001${String(i).padStart(2, "0")}.000100`;
/** Reply `n` (≥ 1) of a thread: a little after its root, before the next root. */
const reply = (threadTs: string, n: number) => `${threadTs.split(".")[0]}.${String(100 + n * 100).padStart(6, "0")}`;

interface Scenario {
  /** Channels with a watermark; messages newer than it, newest first, and whether reading fails. */
  channels: Array<{ id: string; messages: string[]; fail?: boolean; pages?: number }>;
  /** Activity-list threads (channel, root, replies newer than the root). */
  watched: Array<{ channel: string; threadTs: string; replies: string[]; fail?: boolean; lastActiveAt?: number }>;
  /** Extra threads named by the application. */
  extra?: Array<{ channel: string; threadTs: string; after: string; replies: string[]; fail?: boolean }>;
  /** Thread roots `messages.list` reports, with their newest reply (undefined: not returned). */
  roots?: Map<string, string>;
  /** `messages.list` fails. */
  rootsFail?: boolean;
  /** Per-request delay, varied so completion order differs from request order. */
  delay?: (method: string, n: number) => number;
}

interface Run {
  delivered: string[];
  gap: ConnectionGapEvent | undefined;
  peak: number;
  slack: FakeSlack;
  store: SharedStore;
}

async function seed(store: SharedStore, s: Scenario): Promise<void> {
  for (const c of s.channels) await store.set(`gabriel:wm:${TEAM}:c:${c.id}`, WM);
  await store.set(
    `gabriel:threads:${TEAM}`,
    JSON.stringify(s.watched.map((t) => ({ channel: t.channel, threadTs: t.threadTs, ...(t.lastActiveAt !== undefined ? { lastActiveAt: t.lastActiveAt } : {}) }))),
  );
}

/** Starts a client on a persisted state: its first connection is a cold resync. */
async function run(s: Scenario, recovery: RecoveryOptions = {}, store = new SharedStore()): Promise<Run> {
  const slack = new FakeSlack();
  let inflight = 0;
  let peak = 0;
  const track = <T>(method: string, n: number, fn: () => T): Promise<T> => {
    peak = Math.max(peak, ++inflight);
    return tick(s.delay?.(method, n) ?? 10).then(() => {
      inflight--;
      return fn();
    });
  };
  const latest = new Map(s.channels.map((c) => [c.id, c.messages[0] ?? WM]));
  slack.on("client.counts", () => ({ ok: true, channels: [...latest].map(([id, l]) => ({ id, latest: l })), mpims: [], ims: [] }));
  slack.on("conversations.history", (f, n) =>
    track("history", n, () => {
      const c = s.channels.find((x) => x.id === f.channel)!;
      if (c.fail) return { ok: false, error: "channel_not_found" };
      const page = f.cursor ? Number(f.cursor) : 0;
      const pages = c.pages ?? 1;
      const per = Math.ceil(c.messages.length / pages);
      const chunk = c.messages.slice(page * per, (page + 1) * per);
      const more = page + 1 < pages;
      return {
        ok: true,
        has_more: more,
        ...(more ? { response_metadata: { next_cursor: String(page + 1) } } : {}),
        messages: chunk.map((ts) => ({ type: "message", user: "U0BOB000001", text: "m", ts })),
      };
    }),
  );
  const threads = [...s.watched, ...(s.extra ?? [])];
  slack.on("conversations.replies", (f, n) =>
    track("replies", n, () => {
      const t = threads.find((x) => x.channel === f.channel && x.threadTs === f.ts)!;
      if (t.fail) return { ok: false, error: "channel_not_found" };
      return {
        ok: true,
        has_more: false,
        messages: [
          { type: "message", user: "U0BOB000001", text: "root", ts: t.threadTs, thread_ts: t.threadTs },
          ...t.replies.filter((ts) => Number(ts) > Number(f.oldest)).map((ts) => ({ type: "message", user: "U0ALICE0001", text: "r", ts, thread_ts: t.threadTs })),
        ],
      };
    }),
  );
  slack.on("messages.list", (f, n) =>
    track("messages.list", n, () => {
      if (s.rootsFail) return { ok: false, error: "channel_not_found" };
      const ids = JSON.parse(f.message_ids!) as Array<{ channel: string; timestamps: string[] }>;
      const data: Record<string, { messages: Array<Record<string, unknown>> }> = {};
      for (const { channel, timestamps } of ids) {
        data[channel] = {
          messages: timestamps
            .filter((ts) => s.roots?.has(`${channel}:${ts}`))
            .map((ts) => ({ type: "message", user: "U0BOB000001", text: "root", ts, thread_ts: ts, reply_count: 1, latest_reply: s.roots!.get(`${channel}:${ts}`) })),
        };
      }
      return { ok: true, messages_data: data };
    }),
  );
  await seed(store, s);
  const extra = s.extra;
  const client = makeClient(slack, {
    stateStore: store,
    recovery: { ...(extra ? { extraThreads: () => extra.map(({ channel, threadTs, after: a }): ExtraThread => ({ channel, threadTs, after: a })) } : {}), ...recovery },
  });
  clients.push(client);
  const delivered: string[] = [];
  let gap: ConnectionGapEvent | undefined;
  let ready = false;
  client.on("message.created", (e) => void delivered.push(`${e.channel.id}:${e.ts}`));
  client.on("connection.gap", (e) => void (gap = e));
  client.on("connection.ready", () => void (ready = true));
  await client.start();
  await until(() => ready, 5_000, "ready");
  await tick(30);
  return { delivered, gap, peak, slack, store };
}

/** Delivered timestamps per channel, in delivery order. */
function byChannel(delivered: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const d of [...delivered].sort()) out.set(d.split(":")[0]!, []);
  for (const d of delivered) out.get(d.split(":")[0]!)!.push(d.split(":")[1]!);
  return out;
}

/** Channels, activity threads and extra threads with page limits, failures and a duplicate. */
function mixed(): Scenario {
  const channels = Array.from({ length: 6 }, (_, i) => ({
    id: ch(i),
    messages: [`18000009${i}0.000100`, `18000008${i}0.000100`, `18000007${i}0.000100`],
    ...(i === 2 ? { fail: true } : {}),
    ...(i === 4 ? { pages: 3 } : {}),
  }));
  const watched = Array.from({ length: 5 }, (_, i) => ({
    channel: ch(i),
    threadTs: root(i),
    replies: [reply(root(i), 1), reply(root(i), 2)],
    ...(i === 3 ? { fail: true } : {}),
  }));
  const extra = [
    // Its newest reply was also broadcast to channel 0: delivered once.
    { channel: ch(0), threadTs: root(20), after: root(20), replies: [reply(root(20), 1), "1800000900.000100"] },
    { channel: ch(1), threadTs: root(21), after: root(21), replies: [reply(root(21), 1)], fail: true },
    { channel: ch(5), threadTs: root(22), after: root(22), replies: [reply(root(22), 1)] },
  ];
  return { channels, watched, extra };
}

describe("recovery reads (spec/behavior.md §10)", () => {
  it("keeps at most maxConcurrentReads requests in flight across channels and threads", async () => {
    const r = await run(mixed(), { maxConcurrentReads: 5, maxPagesPerChannel: 2 });
    expect(r.peak).toBe(5);
    expect(r.gap).toBeDefined();
  });

  it("defaults to 3 requests in flight, the same as setting 3", async () => {
    const unset = await run(mixed(), { maxPagesPerChannel: 2 });
    const three = await run(mixed(), { maxConcurrentReads: 3, maxPagesPerChannel: 2 });
    expect(unset.peak).toBe(3);
    expect(three.peak).toBe(3);
    expect(byChannel(unset.delivered)).toEqual(byChannel(three.delivered));
    expect({ ...unset.gap, eventId: "" }).toEqual({ ...three.gap, eventId: "" });
  });

  it("delivers the same messages and reports the same gap as a sequential recovery", async () => {
    // Later requests answer sooner, so completion order is the reverse of request order.
    const delay = (_m: string, n: number) => Math.max(1, 40 - n * 3);
    const serial = await run({ ...mixed(), delay }, { maxConcurrentReads: 1, maxPagesPerChannel: 2 });
    const parallel = await run({ ...mixed(), delay }, { maxConcurrentReads: 16, maxPagesPerChannel: 2 });
    expect(serial.peak).toBe(1);
    expect(parallel.peak).toBeGreaterThan(5);
    // Handlers of different channels run side by side; within a channel, in timestamp order.
    expect(byChannel(parallel.delivered)).toEqual(byChannel(serial.delivered));
    for (const list of byChannel(serial.delivered).values()) expect(list).toEqual([...list].sort((a, b) => Number(a) - Number(b)));
    expect({ ...parallel.gap, eventId: "" }).toEqual({ ...serial.gap, eventId: "" });

    const gap = serial.gap!;
    // The broadcast reply of the extra thread is delivered once.
    expect(serial.delivered.filter((d) => d === `${ch(0)}:1800000900.000100`)).toHaveLength(1);
    expect(gap.channelsRecovered).toEqual([ch(0), ch(1), ch(3), ch(4), ch(5)]);
    expect(gap.threadsRecovered).toEqual([
      ...[0, 1, 2, 4].map((i) => ({ channel: ch(i), threadTs: root(i) })),
      { channel: ch(0), threadTs: root(20) },
      { channel: ch(5), threadTs: root(22) },
    ]);
    expect(gap.unrecovered).toEqual([
      { channel: ch(2), fromTs: WM, reason: "api_error" },
      { channel: ch(4), fromTs: WM, reason: "page_limit" },
      { channel: ch(3), threadTs: root(3), fromTs: root(3), reason: "api_error" },
      { channel: ch(1), threadTs: root(21), fromTs: root(21), reason: "api_error" },
    ]);
    expect(gap).toMatchObject({ recovered: false, truncated: true, recoveredCount: serial.delivered.length });
  });

  it("reads one channel's pages one after another", async () => {
    const s: Scenario = { channels: [{ id: ch(0), messages: ["1800000903.000100", "1800000902.000100", "1800000901.000100"], pages: 3 }], watched: [] };
    const r = await run(s, { maxConcurrentReads: 8 });
    expect(r.peak).toBe(1);
    expect(r.slack.callsTo("conversations.history").map((c) => c.fields.cursor)).toEqual([undefined, "1", "2"]);
    expect(r.delivered).toHaveLength(3);
  });
});

describe("recovery under rate limits", () => {
  it("shares one cool-down: requests in flight and queued wait for it, then all succeed", async () => {
    const store = new SharedStore();
    const watched = Array.from({ length: 6 }, (_, i) => ({ channel: ch(i), threadTs: root(i), replies: [reply(root(i), 1)] }));
    await seed(store, { channels: [], watched });
    const slack = new FakeSlack();
    const limited: number[] = [];
    const served: number[] = [];
    slack.on("conversations.replies", async (f, n) => {
      await tick(10);
      if (n <= 3) {
        limited.push(Date.now());
        return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 429, headers: { "retry-after": "1" } });
      }
      served.push(Date.now());
      const t = watched.find((x) => x.threadTs === f.ts)!;
      return { ok: true, has_more: false, messages: t.replies.map((ts) => ({ type: "message", user: "U0ALICE0001", text: "r", ts, thread_ts: t.threadTs })) };
    });
    const client = makeClient(slack, { stateStore: store, recovery: { maxConcurrentReads: 3 } });
    clients.push(client);
    let gap: ConnectionGapEvent | undefined;
    let ready = false;
    client.on("connection.gap", (e) => void (gap = e));
    client.on("connection.ready", () => void (ready = true));
    await client.start();
    await until(() => ready, 5_000, "ready");
    expect(limited).toHaveLength(3);
    // Nothing was sent again before the cool-down ended, not even the threads still queued.
    expect(Math.min(...served)).toBeGreaterThanOrEqual(Math.max(...limited) + 900);
    expect(served).toHaveLength(6);
    expect(gap).toMatchObject({ recovered: true, recoveredCount: 6, unrecovered: [] });
  });

  it("reports rate_limited only once a thread's retries are used up", async () => {
    const store = new SharedStore();
    const watched = [0, 1].map((i) => ({ channel: ch(i), threadTs: root(i), replies: [reply(root(i), 1)] }));
    await seed(store, { channels: [], watched });
    const slack = new FakeSlack();
    slack.on("conversations.replies", (f) =>
      f.ts === root(0)
        ? new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 429, headers: { "retry-after": "1" } })
        : { ok: true, has_more: false, messages: [{ type: "message", user: "U0ALICE0001", text: "r", ts: reply(root(1), 1), thread_ts: root(1) }] },
    );
    const client = makeClient(slack, { stateStore: store, recovery: { maxConcurrentReads: 2 } });
    clients.push(client);
    let gap: ConnectionGapEvent | undefined;
    let ready = false;
    client.on("connection.gap", (e) => void (gap = e));
    client.on("connection.ready", () => void (ready = true));
    await client.start().catch(() => {});
    await until(() => ready, 9_000, "ready");
    // 1 attempt + 3 retries for the limited thread.
    expect(slack.callsTo("conversations.replies").filter((c) => c.fields.ts === root(0))).toHaveLength(4);
    expect(gap?.unrecovered).toEqual([{ channel: ch(0), threadTs: root(0), fromTs: root(0), reason: "rate_limited" }]);
    expect(gap?.threadsRecovered).toEqual([{ channel: ch(1), threadTs: root(1) }]);
  }, 15_000);
});

describe("thread-root check before reading a thread", () => {
  it("skips threads whose root reports no reply newer than the watermark and reads the rest", async () => {
    const s: Scenario = {
      channels: [],
      watched: [
        { channel: ch(0), threadTs: root(0), replies: [] }, // latest_reply == root's watermark: skipped
        { channel: ch(1), threadTs: root(1), replies: [reply(root(1), 1)] }, // newer reply: read
        { channel: ch(2), threadTs: root(2), replies: [reply(root(2), 1)] }, // root not returned: read
      ],
      extra: [
        { channel: ch(3), threadTs: root(3), after: reply(root(3), 2), replies: [reply(root(3), 1), reply(root(3), 2)] }, // nothing after `after`: skipped
        { channel: ch(4), threadTs: root(4), after: root(4), replies: [reply(root(4), 1)] }, // read
      ],
      roots: new Map([
        [`${ch(0)}:${root(0)}`, root(0)],
        [`${ch(1)}:${root(1)}`, reply(root(1), 1)],
        [`${ch(3)}:${root(3)}`, reply(root(3), 2)],
        [`${ch(4)}:${root(4)}`, reply(root(4), 1)],
      ]),
    };
    const r = await run(s);
    expect(r.slack.callsTo("messages.list")).toHaveLength(1);
    expect(r.slack.callsTo("conversations.replies").map((c) => c.fields.ts).sort()).toEqual([root(1), root(2), root(4)]);
    expect(r.delivered.sort()).toEqual([`${ch(1)}:${reply(root(1), 1)}`, `${ch(2)}:${reply(root(2), 1)}`, `${ch(4)}:${reply(root(4), 1)}`]);
    expect(r.gap).toMatchObject({ recovered: true, unrecovered: [] });
  });

  it("reads every thread when messages.list fails", async () => {
    const s: Scenario = {
      channels: [],
      watched: [0, 1].map((i) => ({ channel: ch(i), threadTs: root(i), replies: [reply(root(i), 1)] })),
      roots: new Map([[`${ch(0)}:${root(0)}`, root(0)]]),
      rootsFail: true,
    };
    const r = await run(s);
    expect(r.slack.callsTo("conversations.replies")).toHaveLength(2);
    expect(r.delivered).toHaveLength(2);
    expect(r.gap).toMatchObject({ recovered: true, unrecovered: [] });
  });

  it("batches roots by at most 50 messages and 20 channels per call", () => {
    const wanted = new Map<string, string[]>();
    for (let i = 0; i < 25; i++) wanted.set(ch(i), [root(1), root(2), root(3)]);
    const batches = batchMessageIds(wanted);
    for (const b of batches) {
      expect(b.size).toBeLessThanOrEqual(20);
      expect([...b.values()].reduce((n, t) => n + t.length, 0)).toBeLessThanOrEqual(50);
    }
    expect(batches.flatMap((b) => [...b.values()].flat())).toHaveLength(75);
  });
});

describe("maxConcurrentReads values", () => {
  it("clamps to 1..16, rounds down and falls back to 3", () => {
    expect(normalizeRecoveryConcurrency(undefined)).toBe(3);
    expect(normalizeRecoveryConcurrency(Number.NaN)).toBe(3);
    expect(normalizeRecoveryConcurrency("8")).toBe(3);
    expect(normalizeRecoveryConcurrency(0)).toBe(1);
    expect(normalizeRecoveryConcurrency(-4)).toBe(1);
    expect(normalizeRecoveryConcurrency(2.9)).toBe(2);
    expect(normalizeRecoveryConcurrency(100)).toBe(16);
    expect(normalizeRecoveryConcurrency(Number.POSITIVE_INFINITY)).toBe(16);
  });

  it("starts queued requests in call order", async () => {
    const gate = createReadGate(1);
    const order: number[] = [];
    await Promise.all([0, 1, 2, 3].map((i) => gate(async () => void order.push(i))));
    expect(order).toEqual([0, 1, 2, 3]);
  });
});

describe("watchedThreadsMaxAgeMs", () => {
  const C = "C0GENERAL01";
  const T1 = "1800000001.000100";
  const T2 = "1800000002.000100";
  const HOUR = 3_600_000;

  function tracker(store: MemoryStateStore, now: { t: number }, maxAge?: number) {
    return new WatermarkTracker(store, () => TEAM, 100, silentLogger, 500, { ...(maxAge !== undefined ? { watchedThreadsMaxAgeMs: maxAge } : {}), now: () => now.t });
  }

  it("drops threads idle for longer than the limit, keeps the others", async () => {
    const store = new MemoryStateStore();
    const start = 1_800_000_100_000;
    const now = { t: start };
    const marks = tracker(store, now, 24 * HOUR);
    marks.watchThread(C, T1);
    now.t += 20 * HOUR;
    marks.watchThread(C, T2);
    // A reply older than the thread's last activity (e.g. recovered) does not refresh it.
    marks.begin(C, "1800000003.000100", T1, true);
    marks.complete(C, "1800000003.000100", T1, true);
    await marks.flush();
    expect(await store.get(`gabriel:wm:${TEAM}:t:${C}:${T1}`)).toBe("1800000003.000100");
    now.t += 5 * HOUR; // T1 25 h idle, T2 5 h
    expect(marks.threadWatermarks().map((t) => t.threadTs)).toEqual([T2]);
    expect(marks.isThreadWatched(C, T1)).toBe(false);
    await marks.flush();
    expect(await store.get(`gabriel:wm:${TEAM}:t:${C}:${T1}`)).toBeUndefined();
    expect(JSON.parse((await store.get(`gabriel:threads:${TEAM}`))!)).toEqual([{ channel: C, threadTs: T2, lastActiveAt: start + 20 * HOUR }]);
  });

  it("counts a received reply as activity", () => {
    const store = new MemoryStateStore();
    const now = { t: 1_800_000_000_000 };
    const marks = tracker(store, now, 24 * HOUR);
    marks.watchThread(C, T1);
    now.t += 23 * HOUR;
    const replyTs = `${Math.floor(now.t / 1000)}.000100`;
    marks.begin(C, replyTs, T1);
    now.t += 23 * HOUR;
    expect(marks.threadWatermarks().map((t) => t.threadTs)).toEqual([T1]);
    now.t += 2 * HOUR;
    expect(marks.threadWatermarks()).toEqual([]);
  });

  it("keeps the watermark of an idle thread written in again", async () => {
    const store = new MemoryStateStore();
    const now = { t: 1_800_000_100_000 };
    const marks = tracker(store, now, HOUR);
    marks.watchThread(C, T1);
    marks.begin(C, "1800000003.000100", T1, true);
    marks.complete(C, "1800000003.000100", T1, true);
    now.t += 2 * HOUR;
    marks.watchThread(C, T1);
    expect(marks.threadWatermarks()).toEqual([{ channel: C, threadTs: T1, wm: "1800000003.000100" }]);
  });

  it("never expires explicitly watched threads", () => {
    const store = new MemoryStateStore();
    const now = { t: 1_000 * HOUR };
    const marks = tracker(store, now, HOUR);
    marks.watchThread(C, T1);
    marks.watchExplicit(C, T1);
    now.t += 10 * HOUR;
    expect(marks.threadWatermarks().map((t) => t.threadTs)).toEqual([T1]);
  });

  it("reads a list stored without times as active when loaded", async () => {
    const store = new MemoryStateStore();
    await store.set(`gabriel:threads:${TEAM}`, JSON.stringify([{ channel: C, threadTs: T1 }, { channel: C, threadTs: T2, lastActiveAt: 900 * HOUR }]));
    const now = { t: 1_000 * HOUR };
    const marks = tracker(store, now, 24 * HOUR);
    await marks.load();
    expect(marks.threadWatermarks().map((t) => t.threadTs)).toEqual([T1]);
    now.t += 25 * HOUR;
    expect(marks.threadWatermarks()).toEqual([]);
  });

  it("changes nothing without the option", async () => {
    const store = new MemoryStateStore();
    await store.set(`gabriel:threads:${TEAM}`, JSON.stringify([{ channel: C, threadTs: T1, lastActiveAt: 1 }]));
    const now = { t: 1_000 * HOUR };
    const marks = tracker(store, now);
    await marks.load();
    marks.watchThread(C, T2);
    now.t += 10_000 * HOUR;
    expect(marks.threadWatermarks().map((t) => t.threadTs)).toEqual([T1, T2]);
    expect(normalizeMaxAge(undefined)).toBeUndefined();
    expect(normalizeMaxAge(0)).toBeUndefined();
    expect(normalizeMaxAge(-1)).toBeUndefined();
    expect(normalizeMaxAge(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(normalizeMaxAge(HOUR)).toBe(HOUR);
  });

  it("does not read an expired thread on recovery, and reads it when named as an extra thread", async () => {
    const old = Date.now() - 48 * HOUR;
    const s: Scenario = {
      channels: [],
      watched: [
        { channel: ch(0), threadTs: root(0), replies: [reply(root(0), 1)], lastActiveAt: old },
        { channel: ch(1), threadTs: root(1), replies: [reply(root(1), 1)] },
      ],
    };
    const r = await run(s, { watchedThreadsMaxAgeMs: 24 * HOUR });
    expect(r.slack.callsTo("conversations.replies").map((c) => c.fields.ts)).toEqual([root(1)]);
    expect(r.delivered).toEqual([`${ch(1)}:${reply(root(1), 1)}`]);
    await tick(1_100); // flush
    expect(await r.store.get(`gabriel:threads:${TEAM}`)).not.toContain(root(0));

    const again = await run(
      { ...s, extra: [{ channel: ch(0), threadTs: root(0), after: root(0), replies: [reply(root(0), 1)] }] },
      { watchedThreadsMaxAgeMs: 24 * HOUR },
    );
    expect(again.slack.callsTo("conversations.replies").map((c) => c.fields.ts).sort()).toEqual([root(0), root(1)]);
  });
});
