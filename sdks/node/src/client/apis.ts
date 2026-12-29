import { randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { GabrielCore } from "../core/core.js";
import { GabrielError } from "../errors.js";
import { attachmentEntityIds, attributionUserIds, extractLinkPreviews, extractMentions, mentionReasonsOf, renderMessageMarkdown, toFileRefs } from "../events/normalize.js";
import { parseAttribution, splitAttribution, type AttributionOverride, type MessageAttribution, type RenderedAttribution } from "../markdown/attribution.js";
import { DEFAULT_CHUNK_BUDGET, measureMarkdown } from "../markdown/chunker.js";
import type { ChannelRef, DndInfo, FileRef, LinkPreview, Mention, MentionReason, UserRef, UserStatus } from "../events/types.js";
import { LruCache } from "../util/lru.js";
import { toChannelRecord, toUserRecord, type Hydrator, type UserRecord } from "./hydrator.js";
import { assertChannelId, assertFileId, assertNonEmptyString, assertTs, assertUserId, compareTs, isTs, normalizeEmoji } from "../util/validate.js";

type Obj = Record<string, unknown>;
const s = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const o = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});

/** Highlight delimiters used by search results. */
const HIGHLIGHT = /[]/g;
export const stripHighlight = (text: string): string => text.replace(HIGHLIGHT, "");

function userRef(rec: UserRecord | null | undefined, id: string): UserRef {
  if (!rec) return { id };
  const ref: UserRef = { id };
  if (rec.name) ref.name = rec.name;
  if (rec.displayName) ref.displayName = rec.displayName;
  if (rec.handle) ref.handle = rec.handle;
  if (rec.isBot !== undefined) ref.isBot = rec.isBot;
  if (rec.isExternal !== undefined) ref.isExternal = rec.isExternal;
  return ref;
}

function channelRef(rec: { id: string; name?: string; isPrivate?: boolean; isIm?: boolean; isMpim?: boolean } | null | undefined, id: string): ChannelRef {
  if (!rec) return { id };
  const ref: ChannelRef = { id };
  if (rec.name) ref.name = rec.name;
  if (rec.isPrivate !== undefined) ref.isPrivate = rec.isPrivate;
  if (rec.isIm !== undefined) ref.isIm = rec.isIm;
  if (rec.isMpim !== undefined) ref.isMpim = rec.isMpim;
  return ref;
}

async function senderOf(h: Hydrator, msg: Obj): Promise<UserRef> {
  const bot = o(msg.bot_profile);
  const id = s(msg.user) ?? s(bot.user_id) ?? s(msg.bot_id) ?? "unknown";
  if (s(bot.name) && !s(msg.user)) return { id, name: s(bot.name)!, displayName: s(bot.name)!, isBot: true };
  if (!/^[UW]/.test(id)) return { id, isBot: true };
  const rec = await h.users.load(id).catch(() => undefined);
  return userRef(rec, id);
}

/** One emoji reaction on a message (spec §10.2). */
export interface MessageReaction {
  /** Emoji name without colons, e.g. `eyes`; a skin-tone suffix (`wave::skin-tone-2`) is kept. */
  emoji: string;
  /** Total reported by Slack. */
  count: number;
  /** Who reacted, with resolved names. Slack may truncate the list: it can be shorter than `count`. */
  users: UserRef[];
}

/** The well-formed entries of a raw message's `reactions`. */
function rawReactions(msg: Obj): Array<{ emoji: string; count: number; users: string[] }> {
  if (!Array.isArray(msg.reactions)) return [];
  return msg.reactions.flatMap((entry) => {
    const { name, count, users } = o(entry);
    if (!s(name) || !Number.isInteger(count) || !Array.isArray(users)) return [];
    return [{ emoji: name as string, count: count as number, users: users.filter((u): u is string => s(u) !== undefined) }];
  });
}

/** Loads every user / channel referenced by a list of messages, then renders Markdown. */
async function renderMessages(
  h: Hydrator,
  messages: Obj[],
): Promise<
  Array<{
    msg: Obj;
    sender: UserRef;
    markdown: string;
    linkPreviews: LinkPreview[];
    files: FileRef[];
    mentions: Mention[];
    mentionReasons: MentionReason[];
    reactions: MessageReaction[];
    attribution?: MessageAttribution;
  }>
> {
  const ids = new Set<string>();
  for (const m of messages) {
    if (s(m.user)) ids.add(s(m.user)!);
    for (const mm of (s(m.text) ?? "").matchAll(/<@([UW][A-Z0-9]+)/g)) ids.add(mm[1]!);
    for (const id of attributionUserIds(m)) ids.add(id);
    for (const id of attachmentEntityIds(m).users) ids.add(id);
    for (const { users } of rawReactions(m)) for (const id of users) if (/^[UW]/.test(id)) ids.add(id);
  }
  await Promise.allSettled([...ids].map((id) => h.users.load(id)));
  return Promise.all(
    messages.map(async (msg) => {
      const attribution = parseAttribution(msg.blocks, h.resolver);
      const mentions = extractMentions(splitAttribution(msg.blocks).rest, s(msg.text));
      for (const m of mentions) {
        const name = m.kind === "user" ? h.resolver.userName?.(m.id) : m.kind === "usergroup" ? h.resolver.usergroupHandle?.(m.id) : undefined;
        if (name) m.name = name;
      }
      return {
        msg,
        sender: await senderOf(h, msg),
        markdown: renderMessageMarkdown(msg, h.resolver),
        linkPreviews: extractLinkPreviews(msg, h.resolver),
        files: toFileRefs(msg.files),
        mentions,
        mentionReasons: mentionReasonsOf(mentions, { selfUserId: h.selfUserId, isMySubteam: (id) => h.subteamMembership(id) }),
        reactions: rawReactions(msg).map((r) => ({ ...r, users: r.users.map((id) => userRef(h.users.peek(id), id)) })),
        ...(attribution ? { attribution } : {}),
      };
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// threads

export interface ThreadMessage {
  ts: string;
  sender: UserRef;
  /** What the sender wrote, as standard Markdown; link previews are in `linkPreviews`. */
  markdown: string;
  /** Link previews (unfurls) attached to the message (spec §6.5); empty when none. */
  linkPreviews: LinkPreview[];
  /** Self-declared agent attribution line, removed from `markdown` (spec §9.1). Unverified. */
  attribution?: MessageAttribution;
  files: FileRef[];
  /** Users, user groups and broadcasts mentioned in the body. */
  mentions: Mention[];
  /** Why the message mentions me (same rules as `message.created.mentionReasons`). */
  mentionReasons: MentionReason[];
  /** Emoji reactions (spec §10.2); empty when none. */
  reactions: MessageReaction[];
  isDeleted: boolean;
}

export interface ThreadContext {
  channel: ChannelRef;
  rootTs: string;
  /** The root message, then the replies from oldest to newest. */
  messages: ThreadMessage[];
  /** Whether the thread has replies older than the returned ones. */
  hasMore: boolean;
  participants: UserRef[];
  /** Readable transcript with resolved names, ready to use as LLM input. */
  formattedTranscript: string;
}

function formatTime(ts: string): string {
  const d = new Date(Number(ts.split(".")[0]) * 1000);
  return d.toISOString().replace("T", " ").replace(/\.\d+Z$/, "Z");
}

function previewLines(p: LinkPreview): string[] {
  const link = p.url ? ` <${p.url}>` : "";
  if (!p.forwarded) return [`  [link preview, auto-generated: ${[p.serviceName, p.title?.replace(/\s+/g, " ")].filter(Boolean).join(" — ") || "untitled"}${link}]`];
  const { author, files } = p.forwarded;
  const who = (author?.displayName ?? author?.id)?.replace(/\s+/g, " ");
  return [
    `  [forwarded message${who ? ` from ${who}` : ""}${link}]:`,
    ...(p.text ? p.text.split("\n").map((l) => `    ${l}`) : []),
    ...(files.length ? [`    [files: ${files.map((f) => f.name).join(", ")}]`] : []),
  ];
}

export function formatTranscript(channel: ChannelRef, rootTs: string, messages: ThreadMessage[]): string {
  const where = channel.isIm ? `direct message ${channel.name ?? channel.id}` : `#${channel.name ?? channel.id}`;
  const lines = [`Thread in ${where} (root ${rootTs}), ${messages.length} message(s):`, ""];
  for (const m of messages) {
    const who = m.sender.displayName ?? m.sender.name ?? m.sender.id;
    const handle = m.sender.handle ? ` (@${m.sender.handle})` : "";
    const forwards = m.linkPreviews.some((p) => p.forwarded);
    const body = m.isDeleted ? "_(message deleted)_" : m.markdown || (m.files.length || forwards ? "" : "_(empty)_");
    const files = m.files.length ? `\n  [files: ${m.files.map((f) => f.name).join(", ")}]` : "";
    const previews = m.isDeleted ? [] : m.linkPreviews.flatMap(previewLines);
    const via = m.attribution ? ` [attribution: ${m.attribution.text.replace(/\s+/g, " ")}]` : "";
    lines.push(`[${formatTime(m.ts)}] ${who}${handle}${via}:`);
    if (body || m.files.length) lines.push(...body.split("\n").map((l) => `  ${l}`));
    if (files) lines.push(files);
    lines.push(...previews);
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

/** Root timestamp of the thread a `conversations.replies` page belongs to. */
function threadRootOf(page: Obj[]): string | undefined {
  const first = page[0];
  return first && (s(first.thread_ts) ?? s(first.ts));
}

/** Result of {@link ThreadsApi.watch}. */
export interface ThreadWatchResult {
  /** Replies delivered as `message.created` (`delivery: "backfill"`) by this call, duplicates excluded. */
  recovered: number;
  /** false when the fetch failed or hit the page limit; the thread stays watched and is retried later. */
  complete: boolean;
}

/** An explicitly watched thread and its recovery watermark. */
export interface WatchedThread {
  channel: string;
  threadTs: string;
  watermark: string;
}

/** Hooks into the client's recovery state (watermarks, local watch lists, backfill delivery). */
export interface ThreadWatchHooks {
  /** Activity list (LRU) used by subscribe() / unsubscribe(). */
  noteSubscribed(channel: string, threadTs: string): void;
  noteUnsubscribed(channel: string, threadTs: string): void;
  /** Explicit, local-only list. */
  watch(channel: string, threadTs: string, after: string | undefined): Promise<ThreadWatchResult>;
  unwatch(channel: string, threadTs: string): void;
  watched(): WatchedThread[];
}

export class ThreadsApi {
  constructor(
    private readonly core: GabrielCore,
    private readonly h: Hydrator,
    private readonly hooks: ThreadWatchHooks,
  ) {}

  private async page(channel: string, ts: string, limit: number, range: { cursor?: string | undefined; oldest?: string | undefined; latest?: string | undefined }) {
    const { cursor, oldest, latest } = range;
    return this.core.callWebApi<{ messages?: Obj[]; has_more?: boolean; response_metadata?: { next_cursor?: string } }>(
      "conversations.replies",
      {
        channel,
        ts,
        inclusive: latest === undefined,
        limit,
        include_tombstones: true,
        cached_latest_updates: "{}",
        ...(cursor ? { cursor } : {}),
        ...(oldest ? { oldest } : {}),
        ...(latest ? { latest } : {}),
      },
      { reason: "history-api/fetchReplies" },
    );
  }

  /**
   * The root message and the newest `limit` replies (default 50, at most 1000; the root is not
   * counted), from oldest to newest. `threadTs` may be the root or any reply; the root is located
   * automatically. `latest` keeps only replies older than that timestamp: pass the `ts` of the
   * oldest reply you have to read further back while `hasMore` is true.
   */
  async getContext(opts: { channel: string; threadTs: string; limit?: number; latest?: string }): Promise<ThreadContext> {
    const channel = assertChannelId(opts.channel);
    const ts = assertTs(opts.threadTs, "threadTs");
    const latest = opts.latest === undefined ? undefined : assertTs(opts.latest, "latest");
    const limit = Math.min(Math.max(1, opts.limit ?? 50), 1000);
    // Pages come newest first and each one repeats the root (spec §10.2).
    let from = ts;
    let rootTs: string | undefined;
    let root: Obj | undefined;
    const replies = new Map<string, Obj>();
    let cursor: string | undefined;
    let hasMore = false;
    for (;;) {
      // One more than the replies still needed: the root may count towards the page limit.
      const res = await this.page(channel, from, Math.min(200, limit - replies.size + 1), { cursor, latest });
      const page = res.messages ?? [];
      if (rootTs === undefined) {
        rootTs = threadRootOf(page) ?? ts;
        if (rootTs !== from && !page.some((m) => m.ts === rootTs)) {
          from = rootTs;
          continue;
        }
      }
      for (const m of page) {
        const mts = s(m.ts);
        if (mts === rootTs) root ??= m;
        else if (mts) replies.set(mts, m);
      }
      hasMore = res.has_more === true;
      const next = hasMore ? s(res.response_metadata?.next_cursor) : undefined;
      if (!next || next === cursor || replies.size >= limit) break;
      cursor = next;
    }
    hasMore ||= replies.size > limit;
    const newest = [...replies].sort(([a], [b]) => compareTs(a, b)).slice(-limit);
    const raw = [...(root ? [root] : []), ...newest.map(([, m]) => m)];
    for (const m of raw) if (s(m.ts)) this.h.recordThreadRoot(s(m.ts)!, s(m.thread_ts) ?? null);
    const rendered = await renderMessages(this.h, raw);
    const messages: ThreadMessage[] = rendered.map(({ msg, sender, markdown, linkPreviews, files, mentions, mentionReasons, reactions, attribution }) => ({
      ts: s(msg.ts) ?? "",
      sender,
      markdown,
      linkPreviews,
      ...(attribution ? { attribution } : {}),
      files,
      mentions,
      mentionReasons,
      reactions,
      isDeleted: msg.subtype === "tombstone" || msg.is_deleted === true,
    }));
    const participants = new Map<string, UserRef>();
    for (const m of messages) if (!participants.has(m.sender.id)) participants.set(m.sender.id, m.sender);
    const ch = await this.h.loadChannel(channel).catch(() => null);
    const chRef = channelRef(ch, channel);
    const imName = ch?.imUserId ? this.h.resolver.channelName?.(channel) : undefined;
    if (imName) chRef.name = imName;
    return { channel: chRef, rootTs, messages, hasMore, participants: [...participants.values()], formattedTranscript: formatTranscript(chRef, rootTs, messages) };
  }

  /**
   * Iterates the root (once) and every reply, page by page as Slack returns them: oldest to newest
   * within a page, but newer pages first. A thread longer than `pageSize` is therefore not in
   * chronological order overall.
   */
  async *iterateReplies(opts: { channel: string; threadTs: string; pageSize?: number; oldest?: string }): AsyncIterable<ThreadMessage> {
    const channel = assertChannelId(opts.channel);
    const ts = assertTs(opts.threadTs, "threadTs");
    const pageSize = Math.min(Math.max(1, opts.pageSize ?? 100), 200);
    let cursor: string | undefined;
    let rootTs: string | undefined;
    let rootSeen = false;
    do {
      const res = await this.page(channel, ts, pageSize, { cursor, oldest: opts.oldest });
      const page = res.messages ?? [];
      rootTs ??= threadRootOf(page);
      // Every page repeats the root (spec §10.2).
      const fresh = rootSeen ? page.filter((m) => m.ts !== rootTs) : page;
      rootSeen ||= page.some((m) => m.ts === rootTs);
      for (const r of await renderMessages(this.h, fresh)) {
        yield {
          ts: s(r.msg.ts) ?? "",
          sender: r.sender,
          markdown: r.markdown,
          linkPreviews: r.linkPreviews,
          ...(r.attribution ? { attribution: r.attribution } : {}),
          files: r.files,
          mentions: r.mentions,
          mentionReasons: r.mentionReasons,
          reactions: r.reactions,
          isDeleted: r.msg.subtype === "tombstone",
        };
      }
      cursor = res.has_more ? s(res.response_metadata?.next_cursor) : undefined;
    } while (cursor);
  }

  async markRead(opts: { channel: string; threadTs: string; lastReadTs: string }): Promise<void> {
    await this.core.callWebApi(
      "subscriptions.thread.mark",
      { channel: assertChannelId(opts.channel), thread_ts: assertTs(opts.threadTs, "threadTs"), ts: assertTs(opts.lastReadTs, "lastReadTs"), read: 1 },
      { reason: "marking-thread" },
    );
  }

  /**
   * Subscribes the user to the thread **on Slack** (`subscriptions.thread.add`: it appears in the
   * user's Threads view and notifies them) and adds it to the bounded activity list whose replies
   * are recovered after reconnects. For a local-only watch that changes nothing on Slack, use
   * {@link watch}.
   */
  async subscribe(opts: { channel: string; threadTs: string }): Promise<void> {
    const channel = assertChannelId(opts.channel);
    const threadTs = assertTs(opts.threadTs, "threadTs");
    await this.core.callWebApi("subscriptions.thread.add", { channel, thread_ts: threadTs }, { reason: "thread-subscribe" });
    this.hooks.noteSubscribed(channel, threadTs);
  }

  /** Unsubscribes the user **on Slack** (`subscriptions.thread.remove`). Does not affect {@link watch}. */
  async unsubscribe(opts: { channel: string; threadTs: string }): Promise<void> {
    const channel = assertChannelId(opts.channel);
    const threadTs = assertTs(opts.threadTs, "threadTs");
    await this.core.callWebApi("subscriptions.thread.remove", { channel, thread_ts: threadTs }, { reason: "thread-unsubscribe" });
    this.hooks.noteUnsubscribed(channel, threadTs);
  }

  /**
   * Watches a thread **locally only** (spec/behavior.md §10.1): its replies are recovered after
   * reconnects and restarts (persisted in the state store) without writing anything to Slack — no
   * `subscriptions.*`, no mark, no message.
   *
   * The thread's watermark becomes the newer of its current one and `after` (default `threadTs`).
   * Replies after the watermark are fetched right away and delivered as `message.created` with
   * `delivery: "backfill"`, de-duplicated against realtime events; the promise resolves once their
   * handlers have finished (from inside a handler: once they are queued). Fetch failures resolve
   * with `complete: false` and are retried by the next recovery. Throws only for invalid arguments
   * (`INVALID_ARGUMENT`), a client that was never started (`INVALID_STATE`) or more than
   * `recovery.maxExplicitThreadWatches` threads (`SUBSCRIPTION_CAP_EXCEEDED`).
   */
  async watch(opts: { channel: string; threadTs: string; after?: string }): Promise<ThreadWatchResult> {
    const channel = assertChannelId(opts.channel);
    const threadTs = assertTs(opts.threadTs, "threadTs");
    const after = opts.after === undefined ? undefined : assertTs(opts.after, "after");
    return this.hooks.watch(channel, threadTs, after);
  }

  /** Stops a local {@link watch}. Calls nothing on Slack; idempotent. */
  unwatch(opts: { channel: string; threadTs: string }): void {
    this.hooks.unwatch(assertChannelId(opts.channel), assertTs(opts.threadTs, "threadTs"));
  }

  /** Threads watched with {@link watch}, with their current recovery watermarks. */
  watched(): WatchedThread[] {
    return this.hooks.watched();
  }
}

// ---------------------------------------------------------------------------------------------
// files

export interface FileInfo extends FileRef {
  createdTs?: string;
  sharedIn?: string[];
}

export function toFileInfo(raw: Obj): FileInfo {
  const [ref] = toFileRefs([raw]);
  const info: FileInfo = ref ?? { id: String(raw.id ?? ""), name: "", mimeType: "application/octet-stream", urlPrivate: "" };
  if (typeof raw.created === "number") info.createdTs = String(raw.created);
  const shared = [raw.channels, raw.groups, raw.ims].flatMap((v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []));
  if (shared.length) info.sharedIn = shared;
  return info;
}

const NON_RETRYABLE_UPLOAD = new Set([
  "file_uploads_disabled",
  "file_uploads_except_images_disabled",
  "malware_detected",
  "files_upload_has_exceeded_limit",
  "blocked_file_type",
  "file_upload_size_restricted",
  "file_upload_quota_exceeded",
  "dlp_user_warning",
]);

/** One file of an upload. */
export interface UploadFile {
  filename: string;
  /** Buffer, web/Node readable stream, or text (a string is file content, never a path). */
  content: Buffer | Uint8Array | ReadableStream<Uint8Array> | Readable | string;
  /** Byte length; required to stream without buffering. */
  size?: number;
  title?: string;
  mimeType?: string;
}

export interface UploadOptions extends UploadFile {
  channel?: string;
  threadTs?: string;
  /** Plain-text message posted with the file (Markdown is not rendered; see {@link UploadManyOptions.markdown}). */
  introMarkdown?: string;
}

/** Most files one message can carry, as in the Slack client. */
export const MAX_FILES_PER_MESSAGE = 10;

export interface UploadManyOptions {
  /** 1 to {@link MAX_FILES_PER_MESSAGE} files, shown in this order. */
  files: UploadFile[];
  /** Shares every file in one message here; without it the files are uploaded but not shared. */
  channel?: string;
  threadTs?: string;
  /**
   * Standard Markdown shown above the files in the same message, formatted like `chat.send`
   * (a `markdown` block). It must fit one message: longer text fails with `MSG_TOO_LONG` before
   * anything is uploaded. Requires `channel`.
   */
  markdown?: string;
  /** Overrides the client's `attribution` for this message (`false` = none). Spec §9.1. */
  attribution?: AttributionOverride;
  /**
   * How long to wait for this client's WebSocket echo of the message when the response does not
   * name its ts (default 5000 ms; 0 = do not wait). Only used with `channel`.
   */
  messageTimeoutMs?: number;
}

export interface UploadManyResult {
  /** The uploaded files, in the order given. */
  files: FileInfo[];
  /** Set when the files were shared. */
  channel?: string;
  /**
   * ts of the message that carries the files (for `chat.update` / `chat.delete`). Absent when
   * Slack named it neither in the response nor in an echo within `messageTimeoutMs`.
   */
  ts?: string;
}

/** What the client wires into {@link FilesApi}. */
export interface FilesHooks {
  /** Registers the share message's client_msg_id so its echo is recognized as this client's. */
  noteClientMsgId?(id: string): void;
  /** Loop guard for writes made inside a handler (throws `LOOP_DETECTED`). */
  beforeAutoWrite?(channel: string, threadTs: string | undefined): void;
  /** The attribution a share message carries (`chat.previewAttribution`), or null. */
  attribution?(override: AttributionOverride | undefined, channel: string, threadTs: string | undefined): RenderedAttribution | null;
  /** ts of this client's echo carrying `clientMsgId`, or undefined after `timeoutMs`. */
  echoTs?(clientMsgId: string, timeoutMs: number): Promise<string | undefined>;
  /** Records a ts this client wrote (origin detection, scoped edits). */
  noteSentTs?(ts: string): void;
  /** Records a thread this client wrote in, for recovery (spec §10.1 activity list). */
  noteThreadActivity?(channel: string, threadTs: string): void;
}

const DEFAULT_MESSAGE_TIMEOUT_MS = 5_000;

/** ts of the message that shares these files in `channel`, if the file objects carry it. */
function shareTsOf(files: Obj[], channel: string): string | undefined {
  for (const f of files) {
    const shares = o(f.shares);
    for (const kind of ["public", "private"]) {
      const list = o(shares[kind])[channel];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        const ts = s(o(entry).ts);
        if (ts && isTs(ts)) return ts;
      }
    }
  }
  return undefined;
}

export class FilesApi {
  private readonly hooks: FilesHooks;

  constructor(
    private readonly core: GabrielCore,
    private readonly h: Hydrator,
    /** Client hooks. A bare function is the earlier form of this argument and is taken as `noteClientMsgId`. */
    hooks: FilesHooks | ((clientMsgId: string) => void) = {},
  ) {
    this.hooks = typeof hooks === "function" ? { noteClientMsgId: hooks } : hooks;
  }

  /** Three-step upload: files.getUploadURL → POST bytes → files.completeUpload (shares if channel given). */
  async upload(opts: UploadOptions): Promise<FileInfo> {
    const file = this.checkFile(opts);
    const channel = opts.channel === undefined ? undefined : assertChannelId(opts.channel);
    if (opts.threadTs !== undefined) assertTs(opts.threadTs, "threadTs");
    const fileId = await this.putFile(file);
    const intro = opts.introMarkdown
      ? [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: opts.introMarkdown }] }] }]
      : undefined;
    const { files } = await this.complete([{ id: fileId, title: opts.title ?? file.filename }], channel, opts.threadTs, intro);
    if (channel && opts.threadTs) this.hooks.noteThreadActivity?.(channel, opts.threadTs);
    return toFileInfo(files[0] ?? { id: fileId, name: file.filename });
  }

  /**
   * Uploads several files and shares them in one message, with optional Markdown above them —
   * what the Slack client sends when you attach files and write text. The attribution line
   * (spec §9.1) is added like on `chat.send`. Files are uploaded one by one; if one fails, the
   * call throws before anything is shared (the error names the file).
   */
  async uploadMany(opts: UploadManyOptions): Promise<UploadManyResult> {
    if (!Array.isArray(opts.files) || opts.files.length === 0 || opts.files.length > MAX_FILES_PER_MESSAGE) {
      throw new GabrielError("INVALID_ARGUMENT", `files.uploadMany: pass 1 to ${MAX_FILES_PER_MESSAGE} files`);
    }
    const files = opts.files.map((f) => this.checkFile(f));
    const channel = opts.channel === undefined ? undefined : assertChannelId(opts.channel);
    const threadTs = opts.threadTs === undefined ? undefined : assertTs(opts.threadTs, "threadTs");
    if (threadTs && !channel) throw new GabrielError("INVALID_ARGUMENT", "files.uploadMany: `threadTs` requires `channel`");
    if (opts.markdown !== undefined) {
      if (!channel) throw new GabrielError("INVALID_ARGUMENT", "files.uploadMany: `markdown` requires `channel`");
      if (typeof opts.markdown !== "string" || opts.markdown.trim().length === 0) {
        throw new GabrielError("INVALID_ARGUMENT", "files.uploadMany: `markdown` must be a non-empty string");
      }
    }
    const waitMs = opts.messageTimeoutMs ?? DEFAULT_MESSAGE_TIMEOUT_MS;
    if (!Number.isFinite(waitMs) || waitMs < 0) throw new GabrielError("INVALID_ARGUMENT", "files.uploadMany: `messageTimeoutMs` must be >= 0");

    let blocks: unknown[] | undefined;
    if (channel) {
      const attribution = this.hooks.attribution?.(opts.attribution, channel, threadTs) ?? null;
      if (opts.markdown !== undefined) {
        const budget = DEFAULT_CHUNK_BUDGET - (attribution ? measureMarkdown(attribution.text).effective : 0);
        const size = measureMarkdown(opts.markdown).effective;
        if (size > budget) {
          throw new GabrielError("MSG_TOO_LONG", `files.uploadMany: \`markdown\` is ${size} characters as Slack counts them; one message fits ${budget}. Send long text with chat.send.`);
        }
      }
      const body = opts.markdown !== undefined ? [{ type: "markdown", text: opts.markdown }] : [];
      blocks = attribution ? [attribution.block, ...body] : body.length ? body : undefined;
      this.hooks.beforeAutoWrite?.(channel, threadTs);
    }

    const ids: string[] = [];
    for (const [i, file] of files.entries()) {
      try {
        ids.push(await this.putFile(file));
      } catch (err) {
        if (err instanceof GabrielError) {
          throw new GabrielError(err.code, `file ${i + 1} of ${files.length} (${file.filename}): ${err.message}`, {
            cause: err,
            ...(err.rawSlackError ? { rawSlackError: err.rawSlackError } : {}),
            ...(err.attempts ? { attempts: err.attempts } : {}),
          });
        }
        throw err;
      }
    }
    const { files: raw, clientMsgId } = await this.complete(
      files.map((f, i) => ({ id: ids[i]!, title: f.title ?? f.filename })),
      channel,
      threadTs,
      blocks,
    );
    const byId = new Map(raw.map((f) => [s(f.id), f]));
    const infos = files.map((f, i) => toFileInfo(byId.get(ids[i]!) ?? { id: ids[i]!, name: f.filename }));
    if (!channel) return { files: infos };
    if (threadTs) this.hooks.noteThreadActivity?.(channel, threadTs);
    const ts = shareTsOf(raw, channel) ?? (waitMs > 0 ? await this.hooks.echoTs?.(clientMsgId, waitMs) : undefined);
    if (ts) this.hooks.noteSentTs?.(ts);
    return { files: infos, channel, ...(ts ? { ts } : {}) };
  }

  private checkFile<T extends UploadFile>(file: T): T & { filename: string } {
    if (!file || typeof file !== "object") throw new GabrielError("INVALID_ARGUMENT", "file must be an object");
    const filename = assertNonEmptyString(file.filename, "filename", 255);
    if (/[\\/\0]/.test(filename)) throw new GabrielError("INVALID_ARGUMENT", "filename must not contain path separators");
    return { ...file, filename };
  }

  /** Steps 1 and 2 of an upload: reserves the file and posts its bytes. Returns the file ID. */
  private async putFile(file: UploadFile): Promise<string> {
    const filename = file.filename;
    let body: Buffer | ReadableStream<Uint8Array>;
    let length: number;
    if (typeof file.content === "string") body = Buffer.from(file.content, "utf8");
    else if (file.content instanceof Uint8Array) body = Buffer.from(file.content);
    else if (file.content instanceof Readable) body = Readable.toWeb(file.content) as ReadableStream<Uint8Array>;
    else body = file.content;
    if (Buffer.isBuffer(body)) length = body.byteLength;
    else if (typeof file.size === "number" && file.size >= 0) length = file.size;
    else {
      // Unknown length: the protocol needs it up front, so buffer the stream.
      body = Buffer.from(await new Response(body).arrayBuffer());
      length = body.byteLength;
    }

    const step1 = await this.core.callWebApi<{ file?: string; upload_url?: string }>(
      "files.getUploadURL",
      { filename, length },
      { reason: "upload-queue" },
    );
    const fileId = s(step1.file);
    const uploadUrl = s(step1.upload_url);
    if (!fileId || !uploadUrl) throw new GabrielError("SLACK_API_ERROR", "files.getUploadURL returned no upload URL");

    const attempts = Buffer.isBuffer(body) ? 3 : 1;
    for (let i = 0; ; i++) {
      const { stream, contentType } = multipartBody("file", filename, file.mimeType ?? "application/octet-stream", body);
      try {
        const resp = await this.core.http.fetchAuthenticated(
          uploadUrl,
          { method: "POST", headers: { "Content-Type": contentType }, body: stream, duplex: "half", signal: AbortSignal.timeout(10 * 60_000) } as RequestInit & { signal: AbortSignal },
          { bearer: false },
        );
        await resp.body?.cancel().catch(() => {});
        if (resp.ok) break;
        const err = new GabrielError(resp.status >= 500 ? "SERVER_ERROR" : "SLACK_API_ERROR", `file upload failed (HTTP ${resp.status})`);
        if (resp.status < 500 || i + 1 >= attempts) throw err;
      } catch (err) {
        if (err instanceof GabrielError && err.code === "SLACK_API_ERROR") throw err;
        if (i + 1 >= attempts) throw err;
      }
    }
    return fileId;
  }

  /** Step 3: files.completeUpload, which shares the files in one message when `channel` is given. */
  private async complete(
    files: Array<{ id: string; title: string }>,
    channel: string | undefined,
    threadTs: string | undefined,
    blocks: unknown[] | undefined,
  ): Promise<{ files: Obj[]; clientMsgId: string }> {
    const clientMsgId = randomUUID();
    this.hooks.noteClientMsgId?.(clientMsgId);
    try {
      const res = await this.core.callWebApi<{ files?: unknown[] }>(
        "files.completeUpload",
        {
          files,
          ...(channel ? { channel } : {}),
          ...(threadTs ? { thread_ts: threadTs } : {}),
          ...(blocks ? { blocks } : {}),
          client_msg_id: clientMsgId,
        },
        { reason: "upload-queue", retry: "none" },
      );
      const raw = Array.isArray(res.files) ? res.files.filter((f): f is Obj => !!f && typeof f === "object") : [];
      return { files: raw, clientMsgId };
    } catch (err) {
      const raw = (err as GabrielError).rawSlackError;
      if (raw && NON_RETRYABLE_UPLOAD.has(raw)) throw new GabrielError("PERMISSION_DENIED", `upload rejected: ${raw}`, { rawSlackError: raw });
      throw err;
    }
  }

  async getInfo(fileId: string): Promise<FileInfo> {
    const res = await this.core.callWebApi<{ file?: Obj }>("files.info", { file: assertFileId(fileId) }, { reason: "fetching-a-file-object" });
    if (!res.file) throw new GabrielError("SLACK_API_ERROR", "files.info returned no file");
    return toFileInfo(res.file);
  }

  async delete(fileId: string): Promise<void> {
    await this.core.callWebApi("files.delete", { file: assertFileId(fileId) }, { reason: "delete-file" });
  }

  /** Streams a private file (cookie + bearer). Refuses sign-in pages; enforces `maxBytes`. */
  async downloadStream(fileOrUrl: string | { urlPrivate: string; mimeType?: string }, opts: { maxBytes?: number; signal?: AbortSignal } = {}): Promise<ReadableStream<Uint8Array>> {
    let url: string;
    let expectedMime: string | undefined;
    if (typeof fileOrUrl === "string") {
      if (/^F[A-Z0-9]+$/.test(fileOrUrl)) {
        const info = await this.getInfo(fileOrUrl);
        url = info.urlPrivate;
        expectedMime = info.mimeType;
      } else url = fileOrUrl;
    } else {
      url = fileOrUrl.urlPrivate;
      expectedMime = fileOrUrl.mimeType;
    }
    if (!url) throw new GabrielError("INVALID_ARGUMENT", "file has no private URL");
    const resp = await this.core.http.fetchAuthenticated(url, { method: "GET", ...(opts.signal ? { signal: opts.signal } : {}) });
    if (resp.status === 404) throw new GabrielError("SLACK_API_ERROR", "file not found", { rawSlackError: "file_not_found" });
    if (!resp.ok) throw new GabrielError(resp.status >= 500 ? "SERVER_ERROR" : "PERMISSION_DENIED", `file download failed (HTTP ${resp.status})`);
    const ctype = resp.headers.get("content-type") ?? "";
    if (ctype.includes("text/html") && expectedMime !== "text/html" && (resp.redirected || /signin|login/i.test(resp.url) || expectedMime !== undefined)) {
      await resp.body?.cancel().catch(() => {});
      throw new GabrielError("PERMISSION_DENIED", "download returned an HTML sign-in page; the session cookie / token pair is not accepted");
    }
    const max = opts.maxBytes;
    const declared = Number(resp.headers.get("content-length") ?? NaN);
    if (max !== undefined && Number.isFinite(declared) && declared > max) {
      await resp.body?.cancel().catch(() => {});
      throw new GabrielError("FILE_TOO_LARGE", `file is ${declared} bytes (> maxBytes ${max})`);
    }
    const source = resp.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() });
    if (max === undefined) return source;
    let seen = 0;
    return source.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          seen += chunk.byteLength;
          if (seen > max) {
            controller.error(new GabrielError("FILE_TOO_LARGE", `download exceeded maxBytes ${max}`));
            return;
          }
          controller.enqueue(chunk);
        },
      }),
    );
  }

  async downloadBuffer(fileOrUrl: string | { urlPrivate: string; mimeType?: string }, opts: { maxBytes?: number; signal?: AbortSignal } = {}): Promise<Buffer> {
    const stream = await this.downloadStream(fileOrUrl, opts);
    const chunks: Uint8Array[] = [];
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  }
}

function multipartBody(field: string, filename: string, mime: string, body: Buffer | ReadableStream<Uint8Array>): { stream: ReadableStream<Uint8Array>; contentType: string } {
  const boundary = `----gabriel${randomBytes(12).toString("hex")}`;
  const safeName = filename.replace(/["\r\n]/g, "_");
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${safeName}"\r\nContent-Type: ${mime.replace(/[\r\n]/g, "")}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(head);
      if (Buffer.isBuffer(body)) controller.enqueue(body);
      else {
        const reader = body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          controller.enqueue(value);
        }
      }
      controller.enqueue(tail);
      controller.close();
    },
  });
  return { stream, contentType: `multipart/form-data; boundary=${boundary}` };
}

// ---------------------------------------------------------------------------------------------
// search

export interface SearchOptions {
  count?: number;
  page?: number;
  sort?: "timestamp" | "score";
}

export interface SearchPage<T> {
  items: T[];
  page: number;
  hasMore: boolean;
  totalCount?: number;
}

export interface SearchMessageHit {
  ts: string;
  channel: ChannelRef;
  sender: UserRef;
  /** What the sender wrote, as standard Markdown; link previews are in `linkPreviews`. */
  markdown: string;
  /** Link previews (unfurls) attached to the message (spec §6.5); empty when none. */
  linkPreviews: LinkPreview[];
  /** Self-declared agent attribution line, removed from `markdown` (spec §9.1). Unverified. */
  attribution?: MessageAttribution;
  files: FileRef[];
  mentions: Mention[];
  mentionReasons: MentionReason[];
  threadTs?: string;
  permalink?: string;
}

export class SearchApi {
  constructor(
    private readonly core: GabrielCore,
    private readonly h: Hydrator,
  ) {}

  private async module(module: string, query: string, opts: SearchOptions): Promise<{ items: Obj[]; page: number; hasMore: boolean; total?: number }> {
    const q = assertNonEmptyString(query, "query", 1000);
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    const count = Math.min(100, Math.max(1, Math.floor(opts.count ?? 20)));
    const res = await this.core.callWebApi<{ items?: Obj[]; pagination?: { page?: number; page_count?: number; total_count?: number } }>(
      `search.modules.${module}`,
      {
        module,
        query: q,
        page,
        count,
        sort: opts.sort ?? "timestamp",
        sort_dir: "desc",
        extracts: 1,
        highlight: 1,
        max_extract_len: 200,
        extra_message_data: 1,
        no_user_profile: 1,
        include_files_shares: 1,
        search_context: `desktop_${module}_tab`,
      },
      { reason: "search-api/fetchSearchModule" },
    );
    const p = res.pagination ?? {};
    const items = res.items ?? [];
    const hasMore = typeof p.page_count === "number" ? page < p.page_count : items.length >= count;
    return { items, page, hasMore, ...(typeof p.total_count === "number" ? { total: p.total_count } : {}) };
  }

  async messages(query: string, opts: SearchOptions = {}): Promise<SearchPage<SearchMessageHit>> {
    const r = await this.module("messages", query, opts);
    const flat: Array<{ msg: Obj; channel: Obj }> = [];
    for (const item of r.items) {
      const channel = o(item.channel);
      const msgs = Array.isArray(item.messages) ? (item.messages as Obj[]) : [item];
      for (const m of msgs) flat.push({ msg: m, channel: Object.keys(channel).length ? channel : o(m.channel) });
    }
    const rendered = await renderMessages(
      this.h,
      // Hits do not expose reactions, so do not look up who reacted.
      flat.map((f) => ({ ...f.msg, text: stripHighlight(s(f.msg.text) ?? ""), reactions: undefined })),
    );
    const hits: SearchMessageHit[] = [];
    rendered.forEach((r2, i) => {
      const ch = flat[i]!.channel;
      const ts = s(r2.msg.ts);
      if (!ts) return;
      const chId = s(ch.id) ?? "";
      const hit: SearchMessageHit = {
        ts,
        channel: {
          id: chId,
          ...(s(ch.name) ? { name: stripHighlight(s(ch.name)!) } : {}),
          ...(typeof ch.is_private === "boolean" ? { isPrivate: ch.is_private } : {}),
          ...(typeof ch.is_im === "boolean" ? { isIm: ch.is_im } : {}),
          ...(typeof ch.is_mpim === "boolean" ? { isMpim: ch.is_mpim } : {}),
        },
        sender: r2.sender,
        markdown: stripHighlight(r2.markdown),
        linkPreviews: r2.linkPreviews,
        ...(r2.attribution ? { attribution: r2.attribution } : {}),
        files: r2.files,
        mentions: r2.mentions,
        mentionReasons: r2.mentionReasons,
      };
      const thread = s(r2.msg.thread_ts);
      if (thread) hit.threadTs = thread;
      const permalink = s(r2.msg.permalink);
      if (permalink) hit.permalink = permalink;
      hits.push(hit);
    });
    return { items: hits, page: r.page, hasMore: r.hasMore, ...(r.total !== undefined ? { totalCount: r.total } : {}) };
  }

  async files(query: string, opts: SearchOptions = {}): Promise<SearchPage<FileInfo>> {
    const r = await this.module("files", query, opts);
    const items = r.items.map((it) => {
      const info = toFileInfo(it);
      info.name = stripHighlight(info.name);
      if (info.title) info.title = stripHighlight(info.title);
      return info;
    });
    return { items, page: r.page, hasMore: r.hasMore, ...(r.total !== undefined ? { totalCount: r.total } : {}) };
  }

  async channels(query: string, opts: SearchOptions = {}): Promise<SearchPage<ChannelRef>> {
    const r = await this.module("channels", query, opts);
    const items = r.items.map((c) => {
      const ref: ChannelRef = { id: s(c.id) ?? "" };
      if (s(c.name)) ref.name = stripHighlight(s(c.name)!);
      if (typeof c.is_private === "boolean") ref.isPrivate = c.is_private;
      if (typeof c.is_mpim === "boolean") ref.isMpim = c.is_mpim;
      return ref;
    });
    return { items, page: r.page, hasMore: r.hasMore, ...(r.total !== undefined ? { totalCount: r.total } : {}) };
  }

  async people(query: string, opts: SearchOptions = {}): Promise<SearchPage<UserRef>> {
    const r = await this.module("people", query, opts);
    const teamId = this.core.session.teamId;
    const items = r.items.map((u) => userRef(toUserRecord({ ...u, name: stripHighlight(s(u.name) ?? "") || undefined }, teamId), s(u.id) ?? ""));
    return { items, page: r.page, hasMore: r.hasMore, ...(r.total !== undefined ? { totalCount: r.total } : {}) };
  }

  /** Paged iterator de-duplicated by ts. Search pagination is not a snapshot: results may shift between pages. */
  async *iterateMessages(query: string, opts: Omit<SearchOptions, "page"> & { maxPages?: number } = {}): AsyncIterable<SearchMessageHit> {
    const seen = new Set<string>();
    const maxPages = opts.maxPages ?? 50;
    for (let page = 1; page <= maxPages; page++) {
      const res = await this.messages(query, { ...opts, page });
      for (const hit of res.items) {
        const key = `${hit.channel.id}:${hit.ts}`;
        if (seen.has(key)) continue;
        seen.add(key);
        yield hit;
      }
      if (!res.hasMore) return;
    }
  }

  async *iterateFiles(query: string, opts: Omit<SearchOptions, "page"> & { maxPages?: number } = {}): AsyncIterable<FileInfo> {
    const seen = new Set<string>();
    const maxPages = opts.maxPages ?? 50;
    for (let page = 1; page <= maxPages; page++) {
      const res = await this.files(query, { ...opts, page });
      for (const f of res.items) {
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        yield f;
      }
      if (!res.hasMore) return;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// reactions

export class ReactionsApi {
  constructor(private readonly core: GabrielCore) {}

  /** Idempotent: `already_reacted` is treated as success. */
  async add(opts: { channel: string; ts: string; emoji: string }): Promise<void> {
    await this.call("reactions.add", opts, "already_reacted");
  }

  /** Idempotent: `no_reaction` is treated as success. */
  async remove(opts: { channel: string; ts: string; emoji: string }): Promise<void> {
    await this.call("reactions.remove", opts, "no_reaction");
  }

  private async call(method: string, opts: { channel: string; ts: string; emoji: string }, benign: string): Promise<void> {
    try {
      await this.core.callWebApi(
        method,
        { channel: assertChannelId(opts.channel), timestamp: assertTs(opts.ts), name: normalizeEmoji(opts.emoji) },
        { reason: "changeReactionFromUserAction" },
      );
    } catch (err) {
      if ((err as GabrielError).rawSlackError === benign) return;
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// users & channels

/** Everything the cached `users/info` record says about a user (spec §7.2). */
export interface UserInfo extends UserRef {
  realName?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  title?: string;
  phone?: string;
  /** IANA zone, Slack's label for it and the UTC offset in seconds. */
  timezone?: { id: string; label?: string; offsetSeconds: number };
  avatarUrl?: string;
  /** The user's workspace. */
  teamId?: string;
  status: UserStatus;
  isBot: boolean;
  isAppUser: boolean;
  isExternal: boolean;
  isAdmin: boolean;
  /** Owner or primary owner of the workspace. */
  isOwner: boolean;
  /** Multi- or single-channel guest. */
  isGuest: boolean;
  /** The account was deactivated (Slack shows "You are viewing the archives of a deactivated account"). */
  isDeactivated: boolean;
}

/** A custom profile field with a value, labelled by the workspace field definitions. */
export interface ProfileField {
  /** Field ID (`Xf…`). */
  id: string;
  /** Label shown in Slack; the ID when the definition is unknown. */
  label: string;
  /** Slack field type: `text`, `user`, `date`, `link`, `options_list`, … */
  type: string;
  value: string;
  alt?: string;
  /** Hidden from the profile in the Slack UI (typically synced from an identity provider). */
  isHidden?: boolean;
}

/** Custom profile fields of a user, loaded on demand (spec §7.2). */
export interface UserProfile {
  userId: string;
  fields: ProfileField[];
  /** Value of the field labelled "Team". */
  team?: string;
  /** Value of the field labelled "Department". */
  department?: string;
  /** The manager field as stored: a user ID, an email or a name. `users.getManager()` resolves it. */
  managerField?: ProfileField;
}

interface FieldDef {
  id: string;
  label: string;
  type: string;
  isHidden: boolean;
  fieldName?: string;
}

const FIELD_DEFS_TTL_MS = 60 * 60_000;
const PROFILE_TTL_MS = 5 * 60_000;
const USER_ID_VALUE = /^[UW][A-Z0-9]{2,30}$/;
/** In free text, only a mention or an ID-shaped token (8+ characters with a digit) counts as a user ID. */
const USER_MENTION_VALUE = /^<@([UW][A-Z0-9]{2,30})(?:\|[^>]*)?>$/;
const TEXT_USER_ID_VALUE = /^[UW](?=[A-Z0-9]*\d)[A-Z0-9]{7,30}$/;
const EMAIL_VALUE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

const labelKey = (label: string): string => label.trim().replace(/\*+$/, "").trim().toLowerCase();

/** First field matching `pred`; visible fields win over hidden ones. */
function pickField(fields: ProfileField[], pred: (f: ProfileField) => boolean): ProfileField | undefined {
  return fields.find((f) => pred(f) && !f.isHidden) ?? fields.find(pred);
}

function userInfo(rec: UserRecord): UserInfo {
  const info: UserInfo = {
    ...userRef(rec, rec.id),
    status: rec.status,
    isBot: rec.isBot === true,
    isAppUser: rec.isAppUser === true,
    isExternal: rec.isExternal === true,
    isAdmin: rec.isAdmin === true,
    isOwner: rec.isOwner === true,
    isGuest: rec.isGuest === true,
    isDeactivated: rec.deleted === true,
  };
  for (const k of ["realName", "firstName", "lastName", "email", "title", "phone", "avatarUrl", "teamId"] as const) {
    if (rec[k]) info[k] = rec[k];
  }
  if (rec.timezone) info.timezone = { ...rec.timezone };
  return info;
}

/** An active user group (`@handle`). A message mentions it with `<!subteam^{id}>`. */
export interface UsergroupRef {
  /** `S…` */
  id: string;
  /** Without the leading `@`. */
  handle: string;
  name?: string;
  /** Whether I belong to the group. Absent when the membership is unknown. */
  isMember?: boolean;
}

export class UsergroupsApi {
  constructor(private readonly h: Hydrator) {}

  /**
   * Every active user group. Answered from memory once the list was read (the preload does it at
   * start) and kept current by events; fails when the list cannot be read.
   */
  async list(): Promise<UsergroupRef[]> {
    await this.h.loadUsergroups();
    return this.h.activeUsergroups().map((g) => {
      const isMember = this.h.subteamMembership(g.id);
      return { id: g.id, handle: g.handle, ...(g.name ? { name: g.name } : {}), ...(isMember !== undefined ? { isMember } : {}) };
    });
  }
}

export class UsersApi {
  private fieldDefs: { at: number; defs: Promise<FieldDef[] | null> } | undefined;
  private readonly profiles = new LruCache<string, Promise<UserProfile>>(2_000, PROFILE_TTL_MS);

  constructor(
    private readonly h: Hydrator,
    private readonly core: GabrielCore,
    private readonly search: SearchApi,
  ) {}

  resolve(id: string): Promise<UserRef | null>;
  resolve(ids: string[]): Promise<Array<UserRef | null>>;
  async resolve(idOrIds: string | string[]): Promise<UserRef | null | Array<UserRef | null>> {
    if (Array.isArray(idOrIds)) {
      const ids = idOrIds.map((id) => assertUserId(id));
      const recs = await this.h.users.loadMany(ids);
      return recs.map((r, i) => (r ? userRef(r, ids[i]!) : null));
    }
    const id = assertUserId(idOrIds);
    const rec = await this.h.users.load(id);
    return rec ? userRef(rec, id) : null;
  }

  /** Details from the cached `users/info` record, including `isDeactivated`, `email` and `title`. */
  getInfo(id: string): Promise<UserInfo | null>;
  getInfo(ids: string[]): Promise<Array<UserInfo | null>>;
  async getInfo(idOrIds: string | string[]): Promise<UserInfo | null | Array<UserInfo | null>> {
    if (Array.isArray(idOrIds)) {
      const recs = await this.h.users.loadMany(idOrIds.map((id) => assertUserId(id)));
      return recs.map((r) => (r ? userInfo(r) : null));
    }
    const rec = await this.h.users.load(assertUserId(idOrIds));
    return rec ? userInfo(rec) : null;
  }

  /** Custom profile fields (Team, Department, Manager, …): one `users.profile.get` call, cached five minutes. */
  async getProfile(id: string): Promise<UserProfile> {
    const userId = assertUserId(id);
    const cached = this.profiles.get(userId);
    if (cached) return cached;
    const p = this.loadProfile(userId);
    this.profiles.set(userId, p);
    p.catch(() => {
      if (this.profiles.get(userId) === p) this.profiles.delete(userId);
    });
    return p;
  }

  /**
   * The manager named in the user's profile, loaded only when asked for. `null` when the profile has
   * no manager field or its value (a user ID or an email) does not resolve to exactly one user.
   */
  async getManager(id: string): Promise<UserInfo | null> {
    const field = (await this.getProfile(id)).managerField;
    if (!field) return null;
    const managerId = await this.resolveUserValue(field.value, field.type === "user");
    return managerId ? this.getInfo(managerId) : null;
  }

  getDnd(id: string): Promise<DndInfo>;
  getDnd(ids: string[]): Promise<Record<string, DndInfo>>;
  async getDnd(idOrIds: string | string[]): Promise<DndInfo | Record<string, DndInfo>> {
    if (Array.isArray(idOrIds)) return this.h.fetchDnd(idOrIds.map((id) => assertUserId(id)));
    const id = assertUserId(idOrIds);
    const map = await this.h.fetchDnd([id]);
    return map[id] ?? { enabled: false, nextStartTs: 0, nextEndTs: 0 };
  }

  private async loadProfile(userId: string): Promise<UserProfile> {
    const [res, defs] = await Promise.all([
      this.core.callWebApi<{ profile?: { fields?: unknown } }>("users.profile.get", { user: userId }, { reason: "users/getProfile" }),
      this.loadFieldDefs(),
    ]);
    const raw = o(res.profile?.fields);
    const byId = new Map((defs ?? []).map((d) => [d.id, d]));
    const order = new Map((defs ?? []).map((d, i) => [d.id, i]));
    const fields: ProfileField[] = [];
    for (const [fid, v] of Object.entries(raw)) {
      const value = s(o(v).value);
      if (!value) continue;
      const def = byId.get(fid);
      const alt = s(o(v).alt);
      fields.push({ id: fid, label: def?.label ?? fid, type: def?.type ?? "text", value, ...(alt ? { alt } : {}), ...(def ? { isHidden: def.isHidden } : {}) });
    }
    fields.sort((a, b) => (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER));
    const labelled = (...labels: string[]) => (f: ProfileField) => labels.includes(labelKey(f.label));
    const team = pickField(fields, labelled("team"))?.value;
    const department = pickField(fields, labelled("department"))?.value;
    const managerField =
      pickField(fields, (f) => f.type === "user" && (labelKey(f.label) === "manager" || byId.get(f.id)?.fieldName === "managerId")) ??
      pickField(fields, labelled("manager", "reports to"));
    return { userId, fields, ...(team ? { team } : {}), ...(department ? { department } : {}), ...(managerField ? { managerField } : {}) };
  }

  /** Workspace profile field definitions, shared by every lookup for an hour; `null` when unavailable. */
  private loadFieldDefs(): Promise<FieldDef[] | null> {
    const now = Date.now();
    if (this.fieldDefs && now - this.fieldDefs.at < FIELD_DEFS_TTL_MS) return this.fieldDefs.defs;
    const entry = {
      at: now,
      defs: this.core
        .callWebApi<{ profile?: { fields?: unknown } }>("team.profile.get", {}, { reason: "users/getProfile" })
        .then((r) =>
          (Array.isArray(r.profile?.fields) ? (r.profile.fields as unknown[]) : []).flatMap((x): FieldDef[] => {
            const f = o(x);
            const id = s(f.id);
            if (!id) return [];
            const fieldName = s(f.field_name);
            return [{ id, label: s(f.label) ?? id, type: s(f.type) ?? "text", isHidden: f.is_hidden === true, ...(fieldName ? { fieldName } : {}) }];
          }),
        )
        .catch(() => {
          // Retry on the next lookup rather than keeping the failure for an hour.
          if (this.fieldDefs === entry) this.fieldDefs = undefined;
          return null;
        }),
    };
    this.fieldDefs = entry;
    return entry.defs;
  }

  /** A user ID, or an email that matches exactly one person search hit. */
  private async resolveUserValue(value: string, isUserField: boolean): Promise<string | undefined> {
    const first = value.split(",")[0]!.trim();
    const mention = USER_MENTION_VALUE.exec(first);
    if (mention) return mention[1];
    if ((isUserField ? USER_ID_VALUE : TEXT_USER_ID_VALUE).test(first)) return first;
    if (!EMAIL_VALUE.test(first)) return undefined;
    const hits = await this.search.people(first, { count: 5 });
    const ids = hits.items.map((u) => u.id).filter((x) => x.length > 0);
    if (ids.length === 0) return undefined;
    const infos = await this.h.users.loadMany(ids);
    const exact = infos.filter((r): r is UserRecord => r !== null && r.email?.toLowerCase() === first.toLowerCase());
    return exact.length === 1 ? exact[0]!.id : undefined;
  }
}

export interface HistoryMessage {
  ts: string;
  sender: UserRef;
  /** What the sender wrote, as standard Markdown; link previews are in `linkPreviews`. */
  markdown: string;
  /** Link previews (unfurls) attached to the message (spec §6.5); empty when none. */
  linkPreviews: LinkPreview[];
  /** Self-declared agent attribution line, removed from `markdown` (spec §9.1). Unverified. */
  attribution?: MessageAttribution;
  files: FileRef[];
  /** Users, user groups and broadcasts mentioned in the body. */
  mentions: Mention[];
  /** Why the message mentions me (same rules as `message.created.mentionReasons`). */
  mentionReasons: MentionReason[];
  /** Emoji reactions (spec §10.2); empty when none. */
  reactions: MessageReaction[];
  thread: { rootTs: string; replyCount: number; latestReplyTs?: string } | null;
  /** Raw message subtype (`channel_join`, `bot_message`, `thread_broadcast`, …) if any. */
  subtype?: string;
  isDeleted: boolean;
}

/** A 1:1 direct message or a group direct message I am in. */
export interface DirectConversation {
  /** `isIm` / `isMpim` are set; a 1:1 DM is named `@peer` when the peer resolves. */
  channel: ChannelRef;
  /** Timestamp of the newest message, when Slack reports one. */
  latestTs?: string;
  /** Whether the conversation is open in my sidebar. */
  isOpen?: boolean;
  /** The other person in a 1:1 DM. */
  peer?: UserRef;
}

type Rendered = Awaited<ReturnType<typeof renderMessages>>[number];

export class ChannelsApi {
  constructor(
    private readonly core: GabrielCore,
    private readonly h: Hydrator,
  ) {}

  resolve(id: string): Promise<ChannelRef | null>;
  resolve(ids: string[]): Promise<Array<ChannelRef | null>>;
  async resolve(idOrIds: string | string[]): Promise<ChannelRef | null | Array<ChannelRef | null>> {
    const one = async (id: string) => {
      const rec = await this.h.loadChannel(assertChannelId(id));
      if (!rec) return null;
      const ref = channelRef(rec, id);
      if (rec.isIm && rec.imUserId) {
        await this.h.users.load(rec.imUserId).catch(() => null);
        const name = this.h.resolver.channelName?.(id);
        if (name) ref.name = name;
      }
      return ref;
    };
    return Array.isArray(idOrIds) ? Promise.all(idOrIds.map(one)) : one(idOrIds);
  }

  /** Channel history (main timeline + broadcast replies; plain thread replies are not included). */
  async getHistory(opts: { channel: string; limit?: number; oldest?: string; latest?: string; cursor?: string; inclusive?: boolean }): Promise<{
    messages: HistoryMessage[];
    hasMore: boolean;
    nextCursor?: string;
  }> {
    const res = await this.rawHistory(opts);
    const rendered = await renderMessages(this.h, res.messages);
    const messages = rendered.map(toHistoryMessage);
    return { messages, hasMore: res.hasMore, ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}) };
  }

  /**
   * One page of my direct conversations (1:1 and group), as the DMs view lists them.
   * Read-only: does not open, close or mark any conversation.
   */
  async listDirect(opts: { limit?: number; cursor?: string; includeClosed?: boolean } = {}): Promise<{ items: DirectConversation[]; nextCursor?: string }> {
    const res = await this.core.callWebApi<{ dms?: Obj[]; ims?: Obj[]; mpims?: Obj[]; response_metadata?: { next_cursor?: string } }>(
      "client.dms",
      {
        count: Math.min(250, Math.max(1, Math.floor(opts.limit ?? 50))),
        include_closed: opts.includeClosed ?? true,
        include_channel: true,
        exclude_bots: false,
        ...(opts.cursor ? { cursor: assertNonEmptyString(opts.cursor, "cursor", 2000) } : {}),
      },
      { reason: "dms-tab-populate" },
    );
    const seen = new Set<string>();
    const rows: Array<{ rec: ReturnType<typeof toChannelRecord>; latestTs?: string; isOpen?: boolean }> = [];
    for (const entry of [...(res.dms ?? []), ...(res.ims ?? []), ...(res.mpims ?? [])]) {
      const raw = o(entry.channel);
      const id = s(raw.id) ?? s(entry.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const rec = toChannelRecord({ ...raw, id });
      if (rec.isIm === undefined && rec.isMpim === undefined) rec.isIm = id.startsWith("D");
      this.h.primeChannel(rec);
      const latest = s(entry.latest) ?? s(o(entry.message).ts);
      rows.push({ rec, ...(latest && isTs(latest) ? { latestTs: latest } : {}), ...(typeof raw.is_open === "boolean" ? { isOpen: raw.is_open } : {}) });
    }
    const peers = [...new Set(rows.flatMap((r) => (r.rec.imUserId ? [r.rec.imUserId] : [])))];
    await Promise.allSettled(peers.map((id) => this.h.users.load(id)));
    const items = rows.map(({ rec, latestTs, isOpen }): DirectConversation => {
      const channel = channelRef(rec, rec.id);
      const name = rec.imUserId ? this.h.resolver.channelName?.(rec.id) : undefined;
      if (name) channel.name = name;
      return {
        channel,
        ...(latestTs ? { latestTs } : {}),
        ...(isOpen !== undefined ? { isOpen } : {}),
        ...(rec.imUserId ? { peer: userRef(this.h.users.peek(rec.imUserId), rec.imUserId) } : {}),
      };
    });
    const nextCursor = s(res.response_metadata?.next_cursor);
    return { items, ...(nextCursor ? { nextCursor } : {}) };
  }

  /** Iterates my direct conversations. `activeSince` skips those whose newest message is older (or unknown). */
  async *iterateDirect(opts: { activeSince?: string; includeClosed?: boolean; pageSize?: number; maxPages?: number } = {}): AsyncIterable<DirectConversation> {
    if (opts.activeSince !== undefined) assertTs(opts.activeSince, "activeSince");
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < (opts.maxPages ?? 50); page++) {
      const res = await this.listDirect({ ...(opts.pageSize ? { limit: opts.pageSize } : {}), ...(opts.includeClosed !== undefined ? { includeClosed: opts.includeClosed } : {}), ...(cursor ? { cursor } : {}) });
      for (const item of res.items) {
        if (seen.has(item.channel.id)) continue;
        seen.add(item.channel.id);
        if (opts.activeSince !== undefined && (!item.latestTs || compareTs(item.latestTs, opts.activeSince) < 0)) continue;
        yield item;
      }
      if (!res.nextCursor || res.nextCursor === cursor) return;
      cursor = res.nextCursor;
    }
  }

  /**
   * Fetches specific messages of one conversation by timestamp (top-level messages and thread
   * replies alike). Messages that no longer exist are left out; order follows `timestamps`.
   */
  async getMessages(opts: { channel: string; timestamps: string[] }): Promise<HistoryMessage[]> {
    const channel = assertChannelId(opts.channel);
    const byChannel = await fetchMessages(this.core, this.h, new Map([[channel, opts.timestamps.map((ts) => assertTs(ts, "timestamps"))]]));
    const found = byChannel.get(channel) ?? new Map<string, HistoryMessage>();
    return [...new Set(opts.timestamps)].flatMap((ts) => (found.has(ts) ? [found.get(ts)!] : []));
  }

  /** Raw `conversations.history` page (used by gap recovery). */
  async rawHistory(opts: { channel: string; limit?: number; oldest?: string; latest?: string; cursor?: string; inclusive?: boolean }): Promise<{
    messages: Obj[];
    hasMore: boolean;
    nextCursor?: string;
  }> {
    const channel = assertChannelId(opts.channel);
    if (opts.oldest !== undefined) assertTs(opts.oldest, "oldest");
    if (opts.latest !== undefined) assertTs(opts.latest, "latest");
    const res = await this.core.callWebApi<{ messages?: Obj[]; has_more?: boolean; response_metadata?: { next_cursor?: string } }>(
      "conversations.history",
      {
        channel,
        limit: Math.min(200, Math.max(1, opts.limit ?? 50)),
        inclusive: opts.inclusive ?? false,
        include_pin_count: false,
        no_user_profile: true,
        include_free_team_extra_messages: true,
        include_date_joined: false,
        cached_latest_updates: "{}",
        ...(opts.oldest ? { oldest: opts.oldest } : {}),
        ...(opts.latest ? { latest: opts.latest } : {}),
        ...(opts.cursor ? { cursor: opts.cursor } : {}),
      },
      { reason: "history-api/fetchHistory" },
    );
    const nextCursor = s(res.response_metadata?.next_cursor);
    return { messages: res.messages ?? [], hasMore: res.has_more === true, ...(nextCursor ? { nextCursor } : {}) };
  }

  /** Iterates history newest → oldest. The upper bound is pinned on the first page. */
  async *iterateHistory(opts: { channel: string; oldest?: string; pageSize?: number }): AsyncIterable<HistoryMessage> {
    let cursor: string | undefined;
    let latest: string | undefined;
    do {
      const page = await this.rawHistory({
        channel: opts.channel,
        limit: opts.pageSize ?? 100,
        ...(opts.oldest ? { oldest: opts.oldest } : {}),
        ...(latest ? { latest } : {}),
        ...(cursor ? { cursor } : {}),
      });
      if (latest === undefined) {
        const first = page.messages[0];
        latest = first && isTs(first.ts) ? first.ts : undefined;
        if (latest) cursor = page.nextCursor;
      } else cursor = page.nextCursor;
      for (const r of await renderMessages(this.h, page.messages)) yield toHistoryMessage(r);
      if (!page.hasMore) return;
    } while (cursor);
  }
}

function toHistoryMessage({ msg, sender, markdown, linkPreviews, files, mentions, mentionReasons, reactions, attribution }: Rendered): HistoryMessage {
  const replyCount = typeof msg.reply_count === "number" ? msg.reply_count : 0;
  const threadTs = s(msg.thread_ts);
  const latest = s(msg.latest_reply);
  const subtype = s(msg.subtype);
  return {
    ts: s(msg.ts) ?? "",
    sender,
    markdown,
    linkPreviews,
    ...(attribution ? { attribution } : {}),
    files,
    mentions,
    mentionReasons,
    reactions,
    thread: threadTs ? { rootTs: threadTs, replyCount, ...(latest ? { latestReplyTs: latest } : {}) } : null,
    ...(subtype ? { subtype } : {}),
    isDeleted: subtype === "tombstone" || msg.is_deleted === true,
  };
}

const MESSAGES_LIST_MAX_MESSAGES = 50;
/** `messages.list` rejects more channels per call with `too_many_channels`. */
const MESSAGES_LIST_MAX_CHANNELS = 20;

/** Splits (channel → timestamps) into `messages.list` calls: ≤ 50 messages and ≤ 20 channels each. */
export function batchMessageIds(wanted: Map<string, string[]>): Array<Map<string, string[]>> {
  const batches: Array<Map<string, string[]>> = [];
  let size = 0;
  for (const [channel, tss] of wanted) {
    for (const ts of new Set(tss)) {
      let batch = batches[batches.length - 1];
      if (!batch || size >= MESSAGES_LIST_MAX_MESSAGES || (!batch.has(channel) && batch.size >= MESSAGES_LIST_MAX_CHANNELS)) {
        batches.push((batch = new Map()));
        size = 0;
      }
      batch.set(channel, [...(batch.get(channel) ?? []), ts]);
      size++;
    }
  }
  return batches;
}

/** `messages.list`: full messages for (channel, ts) pairs, keyed by channel then ts. */
async function fetchMessages(core: GabrielCore, h: Hydrator, wanted: Map<string, string[]>): Promise<Map<string, Map<string, HistoryMessage>>> {
  const out = new Map<string, Map<string, HistoryMessage>>();
  for (const ids of batchMessageIds(wanted)) {
    const res = await core.callWebApi<{ messages_data?: Record<string, { messages?: Obj[] }> }>(
      "messages.list",
      { message_ids: [...ids].map(([channel, timestamps]) => ({ channel, timestamps })), org_wide_aware: true, cached_latest_updates: "{}" },
      { reason: "messages-ufm" },
    );
    for (const [channel, data] of Object.entries(res.messages_data ?? {})) {
      const raw = (data.messages ?? []).filter((m) => isTs(m.ts));
      for (const m of raw) h.recordThreadRoot(m.ts as string, s(m.thread_ts) ?? null);
      const bucket = out.get(channel) ?? new Map<string, HistoryMessage>();
      for (const r of await renderMessages(h, raw)) bucket.set(r.msg.ts as string, toHistoryMessage(r));
      out.set(channel, bucket);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// activity

/** Activity feed entry kinds. Mentions: `at_user`, `at_user_group`, `at_channel`, `at_everyone`, `keyword`. */
export type ActivityType = "at_user" | "at_user_group" | "at_channel" | "at_everyone" | "keyword" | "dm" | "thread_v2" | "message_reaction" | (string & {});

export interface ActivityItem {
  /** Stable key of the feed entry. */
  key: string;
  type: ActivityType;
  /** When the entry entered the feed. */
  feedTs: string;
  isUnread: boolean;
  /** Conversation of the message the entry points at, when it points at one. */
  channel?: ChannelRef;
  ts?: string;
  threadTs?: string;
  /** The message itself (absent when it was deleted, is not readable, or `includeMessages` is false). */
  message?: HistoryMessage;
}

function activityTarget(item: Obj): { channel: string; ts: string; threadTs?: string } | undefined {
  const payload = o(o(item.bundle_info).payload);
  const thread = o(payload.thread_entry);
  if (s(thread.channel_id) && isTs(thread.latest_ts)) {
    return { channel: s(thread.channel_id)!, ts: thread.latest_ts, ...(isTs(thread.thread_ts) ? { threadTs: thread.thread_ts } : {}) };
  }
  for (const m of [o(item.message), o(payload.message), o(o(payload.dm_entry).latest_message)]) {
    if (s(m.channel) && isTs(m.ts)) return { channel: s(m.channel)!, ts: m.ts, ...(isTs(m.thread_ts) ? { threadTs: m.thread_ts } : {}) };
  }
  return undefined;
}

/** The Activity feed (mentions, DMs, thread replies, reactions). Reading it does not mark anything read. */
export class ActivityApi {
  constructor(
    private readonly core: GabrielCore,
    private readonly h: Hydrator,
  ) {}

  /** One page of the feed, newest first. `types` selects the entry kinds, e.g. `["at_user"]` for messages that name me. */
  async list(opts: { types: ActivityType[]; limit?: number; cursor?: string; unreadOnly?: boolean; includeMessages?: boolean }): Promise<{ items: ActivityItem[]; nextCursor?: string }> {
    if (!Array.isArray(opts.types) || opts.types.length === 0) throw new GabrielError("INVALID_ARGUMENT", "types must list at least one activity type");
    for (const t of opts.types) if (!/^[a-z][a-z0-9_]{0,60}$/.test(t)) throw new GabrielError("INVALID_ARGUMENT", "invalid activity type");
    const res = await this.core.callWebApi<{ items?: Obj[]; response_metadata?: { next_cursor?: string } }>(
      "activity.feed",
      {
        limit: Math.min(50, Math.max(1, Math.floor(opts.limit ?? 20))),
        types: [...new Set(opts.types)].join(","),
        mode: opts.unreadOnly ? "chrono_unreads" : "chrono_reads_and_unreads",
        ...(opts.unreadOnly ? { unread_only: true } : {}),
        ...(opts.cursor ? { cursor: assertNonEmptyString(opts.cursor, "cursor", 2000) } : {}),
      },
      { reason: "fetchActivityFeed" },
    );
    const entries = (res.items ?? []).flatMap((raw) => {
      const item = o(raw.item);
      const type = s(item.type);
      const feedTs = s(raw.feed_ts);
      if (!type || !feedTs) return [];
      return [{ key: s(raw.key) ?? `${type}:${feedTs}`, type, feedTs, isUnread: raw.is_unread === true, target: activityTarget(item) }];
    });
    const wanted = new Map<string, string[]>();
    for (const e of entries) if (e.target) wanted.set(e.target.channel, [...(wanted.get(e.target.channel) ?? []), e.target.ts]);
    const [messages] = await Promise.all([
      opts.includeMessages === false ? new Map<string, Map<string, HistoryMessage>>() : fetchMessages(this.core, this.h, wanted),
      Promise.allSettled([...wanted.keys()].map((id) => this.h.loadChannel(id))),
    ]);
    const peers = [...wanted.keys()].flatMap((id) => (this.h.peekChannel(id)?.imUserId ? [this.h.peekChannel(id)!.imUserId!] : []));
    await Promise.allSettled(peers.map((id) => this.h.users.load(id)));
    const items = entries.map(({ target, ...base }): ActivityItem => {
      if (!target) return base;
      const rec = this.h.peekChannel(target.channel);
      const channel = channelRef(rec, target.channel);
      const name = rec?.imUserId ? this.h.resolver.channelName?.(target.channel) : undefined;
      if (name) channel.name = name;
      const message = messages.get(target.channel)?.get(target.ts);
      const threadTs = target.threadTs ?? message?.thread?.rootTs;
      return { ...base, channel, ts: target.ts, ...(threadTs ? { threadTs } : {}), ...(message ? { message } : {}) };
    });
    const nextCursor = s(res.response_metadata?.next_cursor);
    return { items, ...(nextCursor ? { nextCursor } : {}) };
  }

  /** Iterates the feed newest → oldest, de-duplicated by key; stops at the first entry older than `since`. */
  async *iterate(opts: { types: ActivityType[]; since?: string; unreadOnly?: boolean; pageSize?: number; maxPages?: number; includeMessages?: boolean }): AsyncIterable<ActivityItem> {
    if (opts.since !== undefined) assertTs(opts.since, "since");
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < (opts.maxPages ?? 100); page++) {
      const res = await this.list({
        types: opts.types,
        ...(opts.pageSize ? { limit: opts.pageSize } : {}),
        ...(opts.unreadOnly ? { unreadOnly: true } : {}),
        ...(opts.includeMessages === false ? { includeMessages: false } : {}),
        ...(cursor ? { cursor } : {}),
      });
      for (const item of res.items) {
        if (opts.since !== undefined && compareTs(item.feedTs, opts.since) < 0) return;
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        yield item;
      }
      if (!res.nextCursor || res.nextCursor === cursor) return;
      cursor = res.nextCursor;
    }
  }
}
