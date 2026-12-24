import { afterEach, describe, expect, it } from "vitest";
import type { GabrielClient, GabrielClientOptions, GabrielEvent } from "../src/index.js";
import { normalizeRecentLimit } from "../src/client/recheck.js";
import { MemoryStateStore } from "../src/state/store.js";
import { FakeSlack, TEAM, makeClient, messageFrame, tick, until } from "./harness.js";

class SharedStore extends MemoryStateStore {
  override readonly persistent = true;
}

let clients: GabrielClient[] = [];
afterEach(async () => {
  for (const c of clients) await c.stop({ drainMs: 100 }).catch(() => {});
  clients = [];
});

const CH = "C0GENERAL01";
const A = "1800000001.000100";
const B = "1800000002.000100";
const C = "1800000003.000100";
const EDIT = "1800000050.000000";

type Body = Record<string, unknown>;
/** Server side of `messages.list`: a stored message, its version, and which channels are readable. */
class Stored {
  readonly messages = new Map<string, { body: Body; version: string }>();
  hidden = false;
  fail = false;
  put(ts: string, over: Body = {}, version = ts): void {
    this.messages.set(ts, { body: { type: "message", user: "U0ALICE0001", text: "hello", ts, ...over }, version });
  }
  serve(slack: FakeSlack): void {
    slack.on("conversations.history", () => ({ ok: true, messages: [], has_more: false }));
    slack.on("messages.list", (f) => {
      if (this.fail) return { ok: false, error: "internal_error" };
      const cached = JSON.parse(f.cached_latest_updates!) as Record<string, unknown>;
      if (Object.values(cached).some((v) => typeof v !== "string")) return { ok: false, error: "invalid_arguments" };
      const data: Record<string, unknown> = {};
      for (const { channel, timestamps } of JSON.parse(f.message_ids!) as Array<{ channel: string; timestamps: string[] }>) {
        if (this.hidden) continue;
        const known = timestamps.filter((ts) => this.messages.has(ts));
        const changed = known.filter((ts) => cached[ts] !== this.messages.get(ts)!.version);
        data[channel] = {
          messages: changed.map((ts) => this.messages.get(ts)!.body),
          latest_updates: Object.fromEntries(changed.map((ts) => [ts, this.messages.get(ts)!.version])),
          unchanged_messages: known.filter((ts) => !changed.includes(ts)),
        };
      }
      return { ok: true, messages_data: data };
    });
  }
}

async function started(slack: FakeSlack, extra: Partial<GabrielClientOptions> = {}) {
  const client = makeClient(slack, extra);
  clients.push(client);
  const events: GabrielEvent[] = [];
  for (const t of ["message.created", "message.updated", "message.deleted", "connection.gap"] as const) client.on(t, (e) => void events.push(e));
  await client.start();
  return { client, events, of: (type: string) => events.filter((e) => e.type === type) as unknown as Array<Record<string, any>> };
}

async function coldReconnect(client: GabrielClient, slack: FakeSlack): Promise<void> {
  const n = slack.sockets.length;
  await until(() => client.core.ws.state === "READY", 3_000, "ready");
  slack.socket.serverClose(1006);
  await until(() => slack.sockets.length === n + 1 && client.core.ws.state === "READY", 5_000, "reconnect");
  await tick(30);
}

const deliver = (slack: FakeSlack, ...tss: string[]) => {
  for (const ts of tss) slack.socket.deliver(messageFrame({ ts, event_ts: ts }));
};

describe("edits and deletions made while disconnected", () => {
  it("delivers them once, and nothing for reactions or unchanged messages", async () => {
    const slack = new FakeSlack();
    const stored = new Stored();
    for (const ts of [A, B, C]) stored.put(ts);
    stored.serve(slack);
    const { client, of } = await started(slack);
    deliver(slack, A, B, C);
    await until(() => of("message.created").length === 3);

    stored.put(A, { text: "fixed", edited: { user: "U0ALICE0001", ts: EDIT } }, "v2");
    stored.messages.delete(B);
    stored.put(C, { reactions: [{ name: "eyes", users: ["U0BOB000001"], count: 1 }] }, "v2");
    await coldReconnect(client, slack);

    expect(of("message.updated")).toMatchObject([{ ts: A, currentMarkdown: "fixed", editedAt: EDIT, delivery: "backfill" }]);
    expect(of("message.updated")[0]).not.toHaveProperty("previousMarkdown");
    expect(of("message.deleted")).toMatchObject([{ deletedTs: B, delivery: "backfill" }]);
    expect(of("connection.gap")).toMatchObject([{ cause: "cold_resync", recovered: true, recoveredCount: 0, updatesRecovered: 2 }]);
    expect(JSON.parse(slack.callsTo("messages.list")[0]!.fields.cached_latest_updates!)).toEqual({ [A]: A, [B]: B, [C]: C });

    await coldReconnect(client, slack);
    expect(JSON.parse(slack.callsTo("messages.list")[1]!.fields.cached_latest_updates!)).toEqual({ [A]: "v2", [C]: "v2" });
    expect(of("message.updated")).toHaveLength(1);
    expect(of("message.deleted")).toHaveLength(1);
    expect(of("connection.gap")).toHaveLength(1);
  });

  it("does not repeat an edit or deletion seen in realtime", async () => {
    const slack = new FakeSlack();
    const stored = new Stored();
    stored.put(A, { text: "fixed", edited: { user: "U0ALICE0001", ts: EDIT } }, "v2");
    stored.serve(slack);
    const { client, of } = await started(slack);
    deliver(slack, A, B);
    await until(() => of("message.created").length === 2);
    slack.socket.deliver({ type: "message", subtype: "message_changed", channel: CH, ts: "1800000050.000200", event_ts: "1800000050.000200", message: stored.messages.get(A)!.body, previous_message: { text: "hello", ts: A } });
    slack.socket.deliver({ type: "message", subtype: "message_deleted", channel: CH, deleted_ts: B, ts: "1800000051.000200" });
    await until(() => of("message.deleted").length === 1 && of("message.updated").length === 1);
    expect(of("message.updated")[0]).not.toHaveProperty("delivery");
    await coldReconnect(client, slack);
    expect(of("message.updated")).toHaveLength(1);
    expect(of("message.deleted")).toHaveLength(1);
  });

  it("delivers a realtime edit or deletion again when its event was dropped", async () => {
    const slack = new FakeSlack();
    const stored = new Stored();
    stored.serve(slack);
    const { client, events, of } = await started(slack, { concurrency: { maxInflightEvents: 2, perKeyConcurrency: 2 } });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    client.on("message.created", () => held);
    deliver(slack, A, B);
    await until(() => of("message.created").length === 2);
    stored.put(A, { text: "fixed", edited: { user: "U0ALICE0001", ts: EDIT } }, "v2");
    slack.socket.deliver({ type: "message", subtype: "message_changed", channel: CH, ts: "1800000050.000200", message: stored.messages.get(A)!.body, previous_message: { text: "hello", ts: A } });
    slack.socket.deliver({ type: "message", subtype: "message_deleted", channel: CH, deleted_ts: B, ts: "1800000051.000200" });
    await tick(50);
    expect(events.filter((e) => e.type !== "message.created")).toEqual([]);
    release();
    await tick(20);
    await coldReconnect(client, slack);
    expect(of("message.updated")).toMatchObject([{ ts: A, delivery: "backfill" }]);
    expect(of("message.deleted")).toMatchObject([{ deletedTs: B, delivery: "backfill" }]);
  });

  it("works across a restart and stores no content", async () => {
    const slack = new FakeSlack();
    const stored = new Stored();
    stored.put(A);
    stored.serve(slack);
    const store = new SharedStore();
    const first = await started(slack, { stateStore: store });
    deliver(slack, A);
    await until(() => first.of("message.created").length === 1);
    await first.client.stop();
    expect(await store.get(`gabriel:recent:${TEAM}`)).toBe(JSON.stringify([[CH, A, null, null]]));
    stored.put(A, { text: "fixed", edited: { user: "U0ALICE0001", ts: EDIT } }, "v2");
    const second = await started(slack, { stateStore: store });
    await until(() => second.of("message.updated").length === 1);
  });

  it("concludes nothing from an unreadable channel or a failed call", async () => {
    const slack = new FakeSlack();
    const stored = new Stored();
    stored.serve(slack);
    const { client, of } = await started(slack);
    deliver(slack, A);
    await until(() => of("message.created").length === 1);
    stored.hidden = true;
    await coldReconnect(client, slack);
    stored.hidden = false;
    stored.fail = true;
    await coldReconnect(client, slack);
    expect(slack.callsTo("messages.list").length).toBeGreaterThanOrEqual(2);
    expect(of("message.deleted")).toEqual([]);
    expect(of("connection.gap")).toEqual([]);
  });

  it("keeps the newest messages within the limit; 0 turns it off", async () => {
    for (const [limit, sent] of [[2, [B, C]], [0, undefined]] as const) {
      const slack = new FakeSlack();
      const stored = new Stored();
      for (const ts of [A, B, C]) stored.put(ts);
      stored.serve(slack);
      const { client, of } = await started(slack, { recovery: { recentMessagesLimit: limit } });
      deliver(slack, A, B, C);
      await until(() => of("message.created").length === 3);
      await coldReconnect(client, slack);
      const call = slack.callsTo("messages.list")[0];
      expect(call && JSON.parse(call.fields.message_ids!)).toEqual(sent && [{ channel: CH, timestamps: [...sent] }]);
    }
    expect([undefined, Number.NaN, -1, 3.9, 5_000].map(normalizeRecentLimit)).toEqual([200, 200, 0, 3, 1_000]);
  });
});

describe("ephemeral messages", () => {
  it("are marked, cannot be answered, and leave no trace in recovery", async () => {
    const slack = new FakeSlack();
    new Stored().serve(slack);
    const store = new SharedStore();
    const client = makeClient(slack, { stateStore: store });
    clients.push(client);
    const errors: unknown[] = [];
    let llm = "";
    client.on("message.created", async (evt, ctx) => {
      if (!evt.isEphemeral) return;
      llm = evt.toLLMContext();
      const writes: Array<() => Promise<unknown>> = [() => ctx.reply("x"), () => ctx.replyStream(), () => ctx.react("eyes")];
      for (const write of writes) {
        await Promise.resolve().then(write).catch((e: unknown) => errors.push(e));
      }
    });
    await client.start();
    slack.socket.deliver(messageFrame({ is_ephemeral: true, user: "USLACKBOT", ts: B }));
    await until(() => errors.length === 3);
    expect(errors).toMatchObject([{ code: "INVALID_STATE" }, { code: "INVALID_STATE" }, { code: "INVALID_STATE" }]);
    expect(llm).toContain("visibility: only the user");
    expect(slack.callsTo("chat.postMessage")).toEqual([]);
    await client.stop();
    expect(await store.get(`gabriel:wm:${TEAM}:c:${CH}`)).toBeUndefined();
    expect(await store.get(`gabriel:recent:${TEAM}`)).toBeUndefined();
  });
});
