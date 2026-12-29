import { afterEach, describe, expect, it } from "vitest";
import type { MessageReaction, ThreadContext, ThreadMessage } from "../src/index.js";
import type { GabrielClient } from "../src/client/client.js";
import { FakeSlack, makeClient } from "./harness.js";

/** Reading past messages: reactions and thread paging (spec/behavior.md §10.2). */

const CH = "C0GENERAL01";
const ROOT = "1800000000.000100";
const ALICE = expect.objectContaining({ id: "U0ALICE0001", displayName: "Alice" }) as unknown;
const BOB = expect.objectContaining({ id: "U0BOB000001", displayName: "Bob" }) as unknown;

let clients: GabrielClient[] = [];
afterEach(async () => {
  for (const c of clients) await c.stop({ drainMs: 100 }).catch(() => {});
  clients = [];
});

async function started(slack: FakeSlack, extra: Parameters<typeof makeClient>[1] = {}) {
  const client = makeClient(slack, extra);
  clients.push(client);
  await client.start();
  return client;
}

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

const replyTs = (i: number) => `${1_800_000_000 + i}.000100`;
/** A root and `n` replies, `r1` … `rn`. */
const thread = (n: number, over: Record<string, unknown> = {}) => [
  { ts: ROOT, thread_ts: ROOT, user: "U0ALICE0001", text: "root", ...over },
  ...Array.from({ length: n }, (_, i) => ({ ts: replyTs(i + 1), thread_ts: ROOT, user: "U0BOB000001", text: `r${i + 1}` })),
];
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `r${from + i}`);
const texts = (messages: ThreadMessage[]) => messages.map((m) => m.markdown);
const transcriptTexts = (ctx: ThreadContext) => ctx.formattedTranscript.split("\n").flatMap((l) => /^ {2}(root|r\d+)$/.exec(l)?.[1] ?? []);

describe("reactions on messages", () => {
  const reactions = [
    { name: "eyes", count: 2, users: ["U0ALICE0001", "U0BOB000001"] },
    { name: "wave::skin-tone-2", count: 60, users: ["U0BOB000001"] },
    { name: "tada", count: 1, users: ["U0NOBODY001"] },
  ];
  const expected = [
    { emoji: "eyes", count: 2, users: [ALICE, BOB] },
    { emoji: "wave::skin-tone-2", count: 60, users: [BOB] },
    { emoji: "tada", count: 1, users: [{ id: "U0NOBODY001" }] },
  ];
  const reacted = { ts: "1800000002.000100", user: "U0ALICE0001", text: "with", reactions };
  const plain = { ts: "1800000001.000100", user: "U0ALICE0001", text: "without" };

  it("come with history: truncated user lists, unknown users, none", async () => {
    const slack = new FakeSlack().on("conversations.history", () => ({ ok: true, has_more: false, messages: [reacted, plain] }));
    const client = await started(slack);
    const { messages } = await client.channels.getHistory({ channel: CH });
    expect(messages.map((m) => m.reactions)).toEqual([expected, []]);
    expect((await collect(client.channels.iterateHistory({ channel: CH }))).map((m) => m.reactions)).toEqual([expected, []]);
    // One batch for everybody on the page, and no extra request per message.
    const lookups = slack.edgeCalls.filter((c) => c.endpoint === "users/info" && "U0NOBODY001" in (c.body.updated_ids as object));
    expect(lookups).toHaveLength(1);
    expect(slack.callsTo("reactions.get")).toEqual([]);
  });

  it("keep the message and the user IDs when the user lookup fails", async () => {
    const slack = new FakeSlack().on("conversations.history", () => ({ ok: true, has_more: false, messages: [reacted] }));
    const failing = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).includes("/users/info") ? Response.json({ ok: false, error: "internal_error" }) : slack.fetch(input, init)) as typeof fetch;
    const client = await started(slack, { advanced: { fetch: failing } });
    const [message] = (await client.channels.getHistory({ channel: CH })).messages;
    expect(message!.markdown).toBe("with");
    expect(message!.reactions[0]).toEqual({ emoji: "eyes", count: 2, users: [{ id: "U0ALICE0001" }, { id: "U0BOB000001" }] });
  });

  it("come with messages by timestamp and activity entries", async () => {
    const slack = new FakeSlack()
      .on("messages.list", () => ({ ok: true, messages_data: { [CH]: { messages: [reacted, plain] } } }))
      .on("activity.feed", () => ({ ok: true, items: [{ key: "k1", feed_ts: reacted.ts, item: { type: "message_reaction", message: { ts: reacted.ts, channel: CH } } }] }));
    const client = await started(slack);
    const got = await client.channels.getMessages({ channel: CH, timestamps: [reacted.ts, plain.ts] });
    expect(got.map((m) => m.reactions)).toEqual([expected, []]);
    const { items } = await client.activity.list({ types: ["message_reaction"] });
    expect(items[0]!.message!.reactions).toEqual(expected);
  });

  it("come with threads, also through a scoped client, and stay out of the transcript", async () => {
    const client = await started(new FakeSlack().serveThread(thread(1, { reactions })));
    const agent = client.scope({ read: { channels: [CH] } });
    for (const threads of [client.threads, agent.threads]) {
      const ctx = await threads.getContext({ channel: CH, threadTs: ROOT });
      expect(ctx.messages.map((m) => m.reactions)).toEqual([expected, []]);
      expect(ctx.formattedTranscript).not.toMatch(/eyes|tada|wave/);
      expect((await collect(threads.iterateReplies({ channel: CH, threadTs: ROOT }))).map((m) => m.reactions)).toEqual([expected, []]);
    }
  });

  it("skip malformed entries", async () => {
    const good = { name: "eyes", count: 1, users: ["U0ALICE0001", 7, null] };
    const bad = [null, "eyes", 3, {}, { count: 1, users: [] }, { name: "", count: 1, users: [] }, { name: "a", count: "1", users: [] }, { name: "a", users: [] }, { name: "a", count: 1 }, { name: "a", count: 1, users: "U0ALICE0001" }];
    const messages = [[...bad, good], "nope", { name: "eyes" }, null].map((r, i) => ({ ...plain, ts: replyTs(9 - i), reactions: r }));
    const client = await started(new FakeSlack().on("conversations.history", () => ({ ok: true, has_more: false, messages })));
    const got = (await client.channels.getHistory({ channel: CH })).messages.map((m): MessageReaction[] => m.reactions);
    expect(got).toEqual([[{ emoji: "eyes", count: 1, users: [ALICE] }], [], [], []]);
  });

  it("are not part of search hits, and cost them no lookup", async () => {
    const slack = new FakeSlack().on("search.modules.messages", () => ({ ok: true, items: [{ channel: { id: CH }, messages: [reacted] }] }));
    const client = await started(slack);
    const { items } = await client.search.messages("with");
    expect(items).toHaveLength(1);
    expect(items[0]).not.toHaveProperty("reactions");
    expect(slack.edgeCalls.some((c) => "U0NOBODY001" in ((c.body.updated_ids ?? {}) as object))).toBe(false);
  });
});

describe.each([{ rootCounts: false }, { rootCounts: true }])("thread paging (root counts towards the page limit: $rootCounts)", (opts) => {
  it("returns the root once and the newest replies in order, across pages", async () => {
    const slack = new FakeSlack().serveThread(thread(350), opts);
    const client = await started(slack);
    const ctx = await client.threads.getContext({ channel: CH, threadTs: ROOT, limit: 250 });
    expect(texts(ctx.messages)).toEqual(["root", ...range(101, 350)]);
    expect(transcriptTexts(ctx)).toEqual(["root", ...range(101, 350)]);
    expect(ctx).toMatchObject({ rootTs: ROOT, hasMore: true });
    expect(ctx.participants.map((p) => p.id)).toEqual(["U0ALICE0001", "U0BOB000001"]);
    expect(slack.callsTo("conversations.replies")).toHaveLength(2);
    expect(slack.callsTo("conversations.replies")[0]!.fields).toMatchObject({ inclusive: "true" });
    expect(slack.callsTo("conversations.replies")[0]!.fields).not.toHaveProperty("latest");
  });

  it.each([
    { limit: 1, from: 350, hasMore: true },
    { limit: 200, from: 151, hasMore: true },
    { limit: 349, from: 2, hasMore: true },
    { limit: 350, from: 1, hasMore: false },
    { limit: 1000, from: 1, hasMore: false },
  ])("limit $limit counts replies only", async ({ limit, from, hasMore }) => {
    const client = await started(new FakeSlack().serveThread(thread(350), opts));
    const ctx = await client.threads.getContext({ channel: CH, threadTs: ROOT, limit });
    expect(texts(ctx.messages)).toEqual(["root", ...range(from, 350)]);
    expect(ctx.hasMore).toBe(hasMore);
  });

  it("reads further back with latest, which is excluded", async () => {
    const slack = new FakeSlack().serveThread(thread(350), opts);
    const client = await started(slack);
    const agent = client.scope({ read: { channels: [CH] } });
    const ctx = await agent.threads.getContext({ channel: CH, threadTs: ROOT, limit: 250, latest: replyTs(300) });
    expect(texts(ctx.messages)).toEqual(["root", ...range(50, 299)]);
    expect(ctx.hasMore).toBe(true);
    for (const { fields } of slack.callsTo("conversations.replies")) expect(fields).toMatchObject({ latest: replyTs(300), inclusive: "false" });

    const rest = await client.threads.getContext({ channel: CH, threadTs: ROOT, limit: 250, latest: ctx.messages[1]!.ts });
    expect(texts(rest.messages)).toEqual(["root", ...range(1, 49)]);
    expect(rest.hasMore).toBe(false);
  });

  it("returns the root alone when latest is not after the first reply", async () => {
    const client = await started(new FakeSlack().serveThread(thread(5), opts));
    for (const latest of [replyTs(1), "1800000000.500000"]) {
      const ctx = await client.threads.getContext({ channel: CH, threadTs: ROOT, latest });
      expect(texts(ctx.messages)).toEqual(["root"]);
      expect(ctx.hasMore).toBe(false);
    }
  });

  it("iterates every reply once, the root once, newer pages first", async () => {
    const client = await started(new FakeSlack().serveThread(thread(25), opts));
    const got = texts(await collect(client.threads.iterateReplies({ channel: CH, threadTs: ROOT, pageSize: 10 })));
    const size = opts.rootCounts ? 9 : 10;
    expect(got.slice(0, size + 1)).toEqual(["root", ...range(26 - size, 25)]);
    expect(got).toHaveLength(26);
    expect(new Set(got)).toEqual(new Set(["root", ...range(1, 25)]));
  });
});

describe("thread reads", () => {
  it("rejects a malformed latest before calling Slack", async () => {
    const slack = new FakeSlack();
    const client = await started(slack);
    await expect(client.threads.getContext({ channel: CH, threadTs: ROOT, latest: "yesterday" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(slack.callsTo("conversations.replies")).toEqual([]);
  });

  it("reads from the root when a reply's timestamp returns that reply alone", async () => {
    const messages = thread(3);
    const slack = new FakeSlack().on("conversations.replies", (f) => ({ ok: true, has_more: false, messages: f.ts === ROOT ? messages : messages.filter((m) => m.ts === f.ts) }));
    const client = await started(slack);
    const ctx = await client.threads.getContext({ channel: CH, threadTs: replyTs(2) });
    expect(ctx.rootTs).toBe(ROOT);
    expect(texts(ctx.messages)).toEqual(["root", "r1", "r2", "r3"]);
    expect(slack.callsTo("conversations.replies").map((c) => c.fields.ts)).toEqual([replyTs(2), ROOT]);
  });

  it("stops when Slack repeats a cursor", async () => {
    const slack = new FakeSlack().on("conversations.replies", () => ({ ok: true, has_more: true, messages: thread(1), response_metadata: { next_cursor: "same" } }));
    const client = await started(slack);
    const ctx = await client.threads.getContext({ channel: CH, threadTs: ROOT });
    expect(texts(ctx.messages)).toEqual(["root", "r1"]);
    expect(ctx.hasMore).toBe(true);
    expect(slack.callsTo("conversations.replies")).toHaveLength(2);
  });
});
