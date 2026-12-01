import { afterEach, describe, expect, it } from "vitest";
import type { GabrielClient } from "../src/client/client.js";
import { FilesApi, MAX_FILES_PER_MESSAGE, type UploadFile } from "../src/client/apis.js";
import type { Hydrator } from "../src/client/hydrator.js";
import { FakeSlack, SELF, makeClient, messageFrame, tick, until } from "./harness.js";

const PAIMON = { name: "Paimon", role: "Assistant" } as const;
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, n]);

let clients: GabrielClient[] = [];
afterEach(async () => {
  for (const c of clients) await c.stop({ drainMs: 100 }).catch(() => {});
  clients = [];
});

/** A fake Slack that accepts uploads; `shares` decides whether completeUpload names the message ts. */
function uploadingSlack(opts: { shares?: boolean } = {}): FakeSlack {
  const slack = new FakeSlack();
  let n = 0;
  slack.on("files.getUploadURL", (f) => {
    const id = `F0FILE0000${++n}`;
    return { ok: true, file: id, upload_url: `https://files.slack.com/upload/v1/${id}`, filename: f.filename };
  });
  slack.on("files.completeUpload", (f) => {
    const files = JSON.parse(f.files!) as Array<{ id: string; title: string }>;
    const share = f.channel && opts.shares ? { shares: { public: { [f.channel]: [{ ts: "1800000100.000200", channel_name: "general" }] } } } : {};
    return { ok: true, files: files.map((x) => ({ id: x.id, name: `${x.title}`, title: x.title, mimetype: "image/png", url_private: `https://files.slack.com/files-pri/T-${x.id}/x.png`, ...share })) };
  });
  return slack;
}

async function started(slack = uploadingSlack(), extra: Parameters<typeof makeClient>[1] = {}) {
  const client = makeClient(slack, extra);
  clients.push(client);
  await client.start();
  return { slack, client };
}

const files = (...names: string[]): UploadFile[] => names.map((filename, i) => ({ filename, content: PNG(i), mimeType: "image/png" }));
const blocksOf = (fields: Record<string, string>) => JSON.parse(fields.blocks!) as Array<Record<string, unknown>>;

describe("files.uploadMany", () => {
  it("shares several files and formatted text in one message", async () => {
    const { slack, client } = await started(uploadingSlack({ shares: true }));
    const res = await client.files.uploadMany({ channel: "C0GENERAL01", markdown: "Two **screenshots**:", files: files("a.png", "b.png") });

    expect(slack.callsTo("files.getUploadURL").map((c) => c.fields.filename)).toEqual(["a.png", "b.png"]);
    expect(slack.uploads.map((u) => u.path)).toEqual(["/upload/v1/F0FILE00001", "/upload/v1/F0FILE00002"]);
    const complete = slack.callsTo("files.completeUpload");
    expect(complete).toHaveLength(1);
    expect(JSON.parse(complete[0]!.fields.files!)).toEqual([
      { id: "F0FILE00001", title: "a.png" },
      { id: "F0FILE00002", title: "b.png" },
    ]);
    expect(complete[0]!.fields.channel).toBe("C0GENERAL01");
    expect(blocksOf(complete[0]!.fields)).toEqual([{ type: "markdown", text: "Two **screenshots**:" }]);
    expect(complete[0]!.fields.client_msg_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(slack.callsTo("chat.postMessage")).toHaveLength(0);

    expect(res.channel).toBe("C0GENERAL01");
    expect(res.ts).toBe("1800000100.000200");
    expect(res.files.map((f) => f.id)).toEqual(["F0FILE00001", "F0FILE00002"]);
  });

  it("puts the attribution line above the text, posts into a thread, and honours per-write overrides", async () => {
    const { slack, client } = await started(uploadingSlack({ shares: true }), { attribution: PAIMON });
    await client.files.uploadMany({ channel: "C0GENERAL01", threadTs: "1800000001.000100", markdown: "see *these*", files: files("a.png") });
    const [first] = slack.callsTo("files.completeUpload");
    expect(first!.fields.thread_ts).toBe("1800000001.000100");
    expect(blocksOf(first!.fields)).toEqual([
      {
        type: "context",
        block_id: "gabriel.attribution.unconfirmed",
        elements: [{ type: "mrkdwn", text: `:robot_face: Paimon (Assistant) · sent for <@${SELF}> · not reviewed` }],
      },
      { type: "markdown", text: "see *these*" },
    ]);

    await client.files.uploadMany({ channel: "C0GENERAL01", markdown: "ok", files: files("b.png"), attribution: { review: "confirmed" } });
    expect(blocksOf(slack.callsTo("files.completeUpload")[1]!.fields)[0]!.block_id).toBe("gabriel.attribution.confirmed");

    await client.files.uploadMany({ channel: "C0GENERAL01", markdown: "plain", files: files("c.png"), attribution: false });
    expect(blocksOf(slack.callsTo("files.completeUpload")[2]!.fields)).toEqual([{ type: "markdown", text: "plain" }]);

    // Files alone still carry the line, so an agent's share stays marked.
    await client.files.uploadMany({ channel: "C0GENERAL01", files: files("d.png") });
    expect(blocksOf(slack.callsTo("files.completeUpload")[3]!.fields).map((b) => b.type)).toEqual(["context"]);
  });

  it("learns the message ts from this client's echo, which is not delivered as an event", async () => {
    const { slack, client } = await started();
    const origins: string[] = [];
    client.on("message.created", (e) => void origins.push(e.origin));
    const pending = client.files.uploadMany({ channel: "C0GENERAL01", markdown: "hi", files: files("a.png") });
    await until(() => slack.callsTo("files.completeUpload").length === 1);
    const cmid = slack.callsTo("files.completeUpload")[0]!.fields.client_msg_id;
    await tick(20);
    slack.socket.deliver(messageFrame({ user: SELF, ts: "1800000200.000300", client_msg_id: cmid, text: "hi", files: [{ id: "F0FILE00001" }] }));
    const res = await pending;
    expect(res.ts).toBe("1800000200.000300");
    await tick(50);
    expect(origins).toEqual([]);
  });

  it("returns without a ts when neither the response nor an echo names it", async () => {
    const { client } = await started();
    const t0 = Date.now();
    const res = await client.files.uploadMany({ channel: "C0GENERAL01", files: files("a.png"), messageTimeoutMs: 60 });
    expect(res.ts).toBeUndefined();
    expect(res.channel).toBe("C0GENERAL01");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
  });

  it("does not wait for an echo when the client has no socket", async () => {
    const slack = uploadingSlack();
    const client = makeClient(slack);
    clients.push(client);
    await client.core.initialize(); // signed in, socket never opened
    expect(client.core.wsState).toBe("DISCONNECTED");
    const t0 = Date.now();
    const res = await client.files.uploadMany({ channel: "C0GENERAL01", files: files("a.png"), messageTimeoutMs: 2_000 });
    expect(res.ts).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it("uploads without sharing when no channel is given", async () => {
    const { slack, client } = await started(uploadingSlack(), { attribution: PAIMON });
    const res = await client.files.uploadMany({ files: files("a.png", "b.png") });
    const [call] = slack.callsTo("files.completeUpload");
    expect(call!.fields.channel).toBeUndefined();
    expect(call!.fields.blocks).toBeUndefined();
    expect(res).toEqual({ files: [expect.objectContaining({ id: "F0FILE00001" }), expect.objectContaining({ id: "F0FILE00002" })] });
  });

  it.each([
    ["no files", { channel: "C0GENERAL01", files: [] }, /1 to 10 files/],
    ["too many files", { channel: "C0GENERAL01", files: files(...Array.from({ length: MAX_FILES_PER_MESSAGE + 1 }, (_, i) => `${i}.png`)) }, /1 to 10 files/],
    ["markdown without channel", { markdown: "hi", files: files("a.png") }, /requires `channel`/],
    ["threadTs without channel", { threadTs: "1800000001.000100", files: files("a.png") }, /requires `channel`/],
    ["blank markdown", { channel: "C0GENERAL01", markdown: "  ", files: files("a.png") }, /non-empty/],
    ["path in a filename", { channel: "C0GENERAL01", files: files("a.png", "../b.png") }, /path separators/],
    ["bad channel", { channel: "general", files: files("a.png") }, /channel/],
    ["negative wait", { channel: "C0GENERAL01", files: files("a.png"), messageTimeoutMs: -1 }, /messageTimeoutMs/],
  ] as const)("rejects %s before uploading anything", async (_label, opts, message) => {
    const { slack, client } = await started();
    await expect(client.files.uploadMany(opts as never)).rejects.toMatchObject({ code: "INVALID_ARGUMENT", message: expect.stringMatching(message) });
    expect(slack.callsTo("files.getUploadURL")).toHaveLength(0);
  });

  it("refuses text longer than one message before uploading anything", async () => {
    const { slack, client } = await started(uploadingSlack(), { attribution: PAIMON });
    const long = "word ".repeat(2_400);
    await expect(client.files.uploadMany({ channel: "C0GENERAL01", markdown: long, files: files("a.png") })).rejects.toMatchObject({ code: "MSG_TOO_LONG" });
    expect(slack.callsTo("files.getUploadURL")).toHaveLength(0);
  });

  it("names the file that failed and shares nothing", async () => {
    const slack = uploadingSlack();
    slack.uploadStatus = (n) => (n === 2 ? 413 : 200);
    const { client } = await started(slack);
    await expect(client.files.uploadMany({ channel: "C0GENERAL01", markdown: "x", files: files("a.png", "b.png", "c.png") })).rejects.toMatchObject({
      code: "SLACK_API_ERROR",
      message: "file 2 of 3 (b.png): file upload failed (HTTP 413)",
    });
    expect(slack.callsTo("files.completeUpload")).toHaveLength(0);
  });

  it("maps a workspace that forbids uploads to PERMISSION_DENIED", async () => {
    const slack = uploadingSlack();
    slack.on("files.completeUpload", () => ({ ok: false, error: "file_uploads_disabled" }));
    const { client } = await started(slack);
    await expect(client.files.uploadMany({ channel: "C0GENERAL01", files: files("a.png") })).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      rawSlackError: "file_uploads_disabled",
    });
  });

  it("lets chat.update and chat.delete work on the share message", async () => {
    const { slack, client } = await started(uploadingSlack({ shares: true }), { attribution: PAIMON });
    slack.on("chat.delete", () => ({ ok: true }));
    const { ts } = await client.files.uploadMany({ channel: "C0GENERAL01", markdown: "v1", files: files("a.png") });
    await client.chat.update({ channel: "C0GENERAL01", ts: ts!, markdown: "v2" });
    await client.chat.delete({ channel: "C0GENERAL01", ts: ts! });
    expect(slack.callsTo("chat.update")[0]!.fields.ts).toBe("1800000100.000200");
    expect(blocksOf(slack.callsTo("chat.update")[0]!.fields).map((b) => b.type)).toEqual(["context", "markdown"]);
    expect(slack.callsTo("chat.delete")[0]!.fields.ts).toBe("1800000100.000200");
  });
});

describe("files.upload", () => {
  it("still shares one file with its intro as plain text and no attribution", async () => {
    const { slack, client } = await started(uploadingSlack(), { attribution: PAIMON });
    const info = await client.files.upload({ filename: "notes.txt", content: "hello\n", channel: "C0GENERAL01", introMarkdown: "*not bold*" });
    expect(info.id).toBe("F0FILE00001");
    expect(slack.uploads[0]!.body).toContain("hello\n");
    const [call] = slack.callsTo("files.completeUpload");
    expect(JSON.parse(call!.fields.files!)).toEqual([{ id: "F0FILE00001", title: "notes.txt" }]);
    expect(blocksOf(call!.fields)).toEqual([{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "*not bold*" }] }] }]);
  });
});

describe("scoped files.uploadMany", () => {
  it("adds the disclosure suffix, refuses attribution overrides and keeps writes in the trigger thread", async () => {
    const { slack, client } = await started(uploadingSlack({ shares: true }), { attribution: PAIMON });
    const open = client.scope({ write: { disclosureSuffix: "\n_ai_" } });
    await open.files.uploadMany({ channel: "C0GENERAL01", markdown: "chart", files: files("a.png") });
    expect(blocksOf(slack.callsTo("files.completeUpload")[0]!.fields)[1]).toEqual({ type: "markdown", text: "chart\n_ai_" });
    await expect(open.files.uploadMany({ channel: "C0GENERAL01", markdown: "x", files: files("a.png"), attribution: false })).rejects.toMatchObject({
      code: "SCOPE_POLICY_VIOLATION",
    });

    const agent = client.scope({ write: { targetScope: "trigger_thread_only" } });
    await expect(agent.files.uploadMany({ channel: "C0GENERAL01", files: files("a.png") })).rejects.toMatchObject({ code: "SCOPE_POLICY_VIOLATION" });
    const results: string[] = [];
    client.on("message.created", async (evt) => {
      const tryIt = (label: string, fn: () => Promise<unknown>) =>
        fn().then(
          () => results.push(`${label}:ok`),
          (e: { code: string }) => results.push(`${label}:${e.code}`),
        );
      await tryIt("thread", () => agent.files.uploadMany({ channel: evt.channel.id, threadTs: evt.ts, markdown: "here", files: files("a.png") }));
      await tryIt("top-level", () => agent.files.uploadMany({ channel: evt.channel.id, markdown: "here", files: files("a.png") }));
    });
    slack.socket.deliver(messageFrame());
    await until(() => results.length === 2);
    expect(results).toEqual(["thread:ok", "top-level:SCOPE_POLICY_VIOLATION"]);
  });
});

describe("files: threads, approval params, constructor", () => {
  async function coldReconnect(client: GabrielClient, slack: FakeSlack): Promise<void> {
    const sockets = slack.sockets.length;
    client.core.ws.markReady(false);
    slack.socket.serverClose(1006); // no fast-reconnect ticket → cold reconnect
    await until(() => slack.sockets.length === sockets + 1, 5_000, "reconnect");
  }

  it("adds threads it shares into to the recovery activity list, like chat.send", async () => {
    const slack = uploadingSlack({ shares: true });
    slack.on("conversations.replies", () => ({ ok: true, has_more: false, messages: [] }));
    const { client } = await started(slack);
    await client.files.uploadMany({ channel: "C0GENERAL01", threadTs: "1800000001.000100", markdown: "chart", files: files("a.png") });
    await client.files.upload({ filename: "b.txt", content: "b", channel: "C0GENERAL01", threadTs: "1800000002.000100" });
    await client.files.uploadMany({ channel: "C0GENERAL01", markdown: "top level", files: files("c.png") });

    const before = slack.callsTo("conversations.replies").length;
    await coldReconnect(client, slack);
    await until(() => slack.callsTo("conversations.replies").length >= before + 2);
    await tick(20);
    const fetched = slack.callsTo("conversations.replies").slice(before).map((c) => c.fields.ts).sort();
    expect(fetched).toEqual(["1800000001.000100", "1800000002.000100"]);
  });

  it("shows the approval hook the text, thread and file names of both upload calls", async () => {
    const { slack, client } = await started(uploadingSlack({ shares: true }));
    const seen: Array<[string, unknown]> = [];
    const agent = client.scope({
      write: { disclosureSuffix: "\n_ai_" },
      approval: async (action, params) => {
        seen.push([action, params]);
        return !(params as { markdown?: string }).markdown?.includes("secret");
      },
    });
    await agent.files.uploadMany({ channel: "C0GENERAL01", threadTs: "1800000001.000100", markdown: "chart", files: files("a.png", "b.png") });
    await agent.files.upload({ filename: "notes.txt", content: "hi", channel: "C0GENERAL01", threadTs: "1800000001.000100", introMarkdown: "notes" });
    expect(seen).toEqual([
      ["files.upload", { filenames: ["a.png", "b.png"], channel: "C0GENERAL01", threadTs: "1800000001.000100", markdown: "chart" }],
      ["files.upload", { filename: "notes.txt", channel: "C0GENERAL01", threadTs: "1800000001.000100", introMarkdown: "notes" }],
    ]);

    const uploads = slack.uploads.length;
    await expect(agent.files.uploadMany({ channel: "C0GENERAL01", markdown: "the secret", files: files("a.png") })).rejects.toMatchObject({
      code: "SCOPE_POLICY_VIOLATION",
    });
    expect(slack.uploads.length).toBe(uploads);
  });

  it("still accepts the earlier constructor form: a client_msg_id callback", async () => {
    const { slack, client } = await started();
    const ids: string[] = [];
    const hydrator = (client as unknown as { hydrator: Hydrator }).hydrator;
    const api = new FilesApi(client.core, hydrator, (id) => ids.push(id));
    await api.upload({ filename: "a.txt", content: "a", channel: "C0GENERAL01" });
    expect(ids).toEqual([slack.callsTo("files.completeUpload")[0]!.fields.client_msg_id]);
  });
});
