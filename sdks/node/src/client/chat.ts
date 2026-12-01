import { randomUUID } from "node:crypto";
import type { GabrielCore } from "../core/core.js";
import { GabrielError, describeAttempts, type RequestAttempt } from "../errors.js";
import { contentHash } from "../events/normalize.js";
import {
  markdownToPlainText,
  renderAttribution,
  resolveAttribution,
  type AttributionOverride,
  type DefaultAttribution,
  type RenderedAttribution,
} from "../markdown/attribution.js";
import { chunkMarkdown, DEFAULT_CHUNK_BUDGET, DEFAULT_CHUNK_MIN, measureMarkdown } from "../markdown/chunker.js";
import { anySignal, sleep } from "../util/async.js";
import type { Logger } from "../util/logger.js";
import { LruCache } from "../util/lru.js";
import { PrioritySemaphore, TokenBucket, type SendPriority } from "../util/semaphore.js";
import { assertChannelId, assertTs, isTs } from "../util/validate.js";
import type { SelfRegistry } from "./origin.js";
import { StreamControllerImpl, type StreamController } from "./stream.js";

export interface SendOptions {
  channel: string;
  /** Standard Markdown (sent as `markdown_text`). Exactly one of markdown / blocks. */
  markdown?: string;
  blocks?: unknown[];
  threadTs?: string;
  /** Also post a thread reply to the channel. */
  broadcast?: boolean;
  priority?: "interactive" | "normal";
  /** Restore the channel's unread cursor after sending (best effort). */
  preserveUnreadCursor?: boolean;
  /** Split oversized Markdown into several messages (default true). */
  autoChunk?: boolean;
  /** Overrides the client's `attribution` for this write (`false` = none). Spec §9.1. */
  attribution?: AttributionOverride;
}

export interface SendResult {
  channel: string;
  ts: string;
  chunkTs: string[];
}

export interface UpdateOptions {
  channel: string;
  ts: string;
  markdown?: string;
  blocks?: unknown[];
  /** Overrides the client's `attribution` for this edit (`false` = none). */
  attribution?: AttributionOverride;
}

export interface CreateStreamOptions {
  channel: string;
  threadTs?: string;
  initialMarkdown?: string;
  preserveUnreadCursor?: boolean;
  /** Overrides the client's `attribution` for every message of this stream (`false` = none). */
  attribution?: AttributionOverride;
}

export interface ChatSchedulerOptions {
  /** Cross-channel send concurrency; one slot is reserved for `interactive` (default 4). */
  globalSendConcurrency?: number;
  /**
   * Hard deadline per posted message (default 75000), from leaving the channel queue: covers
   * the wait for a send slot and every HTTP attempt (4 × 15s plus back-off).
   */
  itemDeadlineMs?: number;
  /** Workspace-wide stream refresh rate shared by all streams (default 2/s, burst 4). */
  streamUpdatesPerSecond?: number;
  /** Minimum interval between refreshes of one stream (default 500ms). */
  streamMinIntervalMs?: number;
  /** Notice appended to unfinished streams on `client.stop()`. */
  interruptedNotice?: string;
}

/** Hooks implemented by the client (loop guard, unread-cursor guard, recovery bookkeeping). */
export interface ChatHooks {
  beforeAutoWrite(channel: string, threadTs: string | undefined): void;
  withUnreadGuard<T>(channel: string, enabled: boolean, fn: () => Promise<T>): Promise<T>;
  noteThreadActivity(channel: string, threadTs: string): void;
  selfUserId(): string;
}

type OutgoingMessage = {
  channel: string;
  markdown?: string;
  blocks?: unknown[];
  threadTs?: string | undefined;
  broadcast?: boolean | undefined;
  attribution?: RenderedAttribution | null;
};

const CHAT_WINDOW_MS = 2_000;
const NOT_FOUND_RETRY_MS = 175;
const NOT_FOUND_RETRIES = 10;

/** Chunk budget left for the body once the attribution line is counted. */
function budgetFor(attribution: RenderedAttribution | null): number {
  return attribution ? DEFAULT_CHUNK_BUDGET - measureMarkdown(attribution.text).effective : DEFAULT_CHUNK_BUDGET;
}

/**
 * Body fields of a post or edit. With attribution, Markdown goes in a `markdown` block
 * after the attribution block (`markdown_text` cannot be combined with `blocks`) and `text`
 * carries a plain-text fallback.
 */
function bodyFields(markdown: string | undefined, blocks: unknown[] | undefined, attribution: RenderedAttribution | null | undefined): Record<string, unknown> {
  if (!attribution) return markdown !== undefined ? { markdown_text: markdown } : { blocks };
  if (markdown === undefined) return { blocks: [attribution.block, ...(blocks ?? [])] };
  return { blocks: [attribution.block, { type: "markdown", text: markdown }], text: markdownToPlainText(markdown) || "…" };
}

function tsToMs(ts: string): number {
  return Number(ts.split(".")[0]) * 1000 + Number((ts.split(".")[1] ?? "0").padEnd(6, "0").slice(0, 3));
}

export class ChatApi {
  private readonly semaphore: PrioritySemaphore;
  private readonly bucket: TokenBucket;
  private readonly channelTails = new Map<string, Promise<unknown>>();
  private readonly echoes = new LruCache<string, string>(2000, 5 * 60_000);
  private readonly echoWaiters = new Map<string, Array<(ts: string | undefined) => void>>();
  private readonly sentAt = new LruCache<string, number>(5000, 60_000);
  private readonly typingAt = new LruCache<string, number>(1000, 60_000);
  private readonly streams = new Set<StreamControllerImpl>();
  private readonly itemDeadlineMs: number;
  private readonly streamMinIntervalMs: number;
  readonly interruptedNotice: string;

  constructor(
    private readonly core: GabrielCore,
    private readonly registry: SelfRegistry,
    private readonly hooks: ChatHooks,
    private readonly logger: Logger,
    opts: ChatSchedulerOptions = {},
    private readonly defaultAttribution?: DefaultAttribution,
  ) {
    this.semaphore = new PrioritySemaphore(opts.globalSendConcurrency ?? 4, 1);
    const rate = opts.streamUpdatesPerSecond ?? 2;
    this.bucket = new TokenBucket(rate, Math.max(1, Math.ceil(rate * 2)));
    this.itemDeadlineMs = opts.itemDeadlineMs ?? 75_000;
    this.streamMinIntervalMs = opts.streamMinIntervalMs ?? 500;
    this.interruptedNotice = opts.interruptedNotice ?? "\n\n_(interrupted)_";
  }

  /** Records a WebSocket echo of a message the SDK sent (dual-channel confirmation). */
  noteEcho(clientMsgId: string, ts: string): void {
    this.echoes.set(clientMsgId, ts);
    const waiters = this.echoWaiters.get(clientMsgId);
    if (!waiters) return;
    this.echoWaiters.delete(clientMsgId);
    for (const resolve of waiters) resolve(ts);
  }

  /** ts of this client's echo carrying `clientMsgId`: at once if seen, else when it arrives, or undefined after `timeoutMs`. */
  echoTs(clientMsgId: string, timeoutMs: number): Promise<string | undefined> {
    const seen = this.echoes.get(clientMsgId);
    if (seen !== undefined || timeoutMs <= 0) return Promise.resolve(seen);
    return new Promise((resolve) => {
      const done = (ts: string | undefined) => {
        clearTimeout(timer);
        const list = this.echoWaiters.get(clientMsgId)?.filter((w) => w !== done);
        if (list?.length) this.echoWaiters.set(clientMsgId, list);
        else this.echoWaiters.delete(clientMsgId);
        resolve(ts);
      };
      const timer = setTimeout(() => done(undefined), timeoutMs);
      this.echoWaiters.set(clientMsgId, [...(this.echoWaiters.get(clientMsgId) ?? []), done]);
    });
  }

  /** Called by the client for every message.deleted frame (cancels affected streams). */
  noteDeleted(ts: string): void {
    for (const s of this.streams) s.notifyDeleted(ts);
  }

  get activeStreams(): ReadonlySet<StreamControllerImpl> {
    return this.streams;
  }

  /**
   * The exact attribution line and block a write with `override` would carry, or null when
   * attribution is off. No request is made; requires a started client (for the self mention).
   */
  previewAttribution(override?: AttributionOverride, where: { channel?: string; threadTs?: string } = {}): RenderedAttribution | null {
    return this.attributionFor(override, where.channel ?? "", where.threadTs);
  }

  private attributionFor(override: AttributionOverride | undefined, channel: string, threadTs: string | undefined): RenderedAttribution | null {
    const a = resolveAttribution(this.defaultAttribution, override);
    return a ? renderAttribution(a, { selfUserId: this.hooks.selfUserId(), channel, ...(threadTs ? { threadTs } : {}) }) : null;
  }

  async send(opts: SendOptions, ctxSignal?: AbortSignal): Promise<SendResult> {
    const channel = assertChannelId(opts.channel);
    if (opts.threadTs !== undefined) assertTs(opts.threadTs, "threadTs");
    if ((opts.markdown === undefined) === (opts.blocks === undefined)) {
      throw new GabrielError("INVALID_ARGUMENT", "chat.send: pass exactly one of `markdown` or `blocks`");
    }
    if (opts.markdown !== undefined && (typeof opts.markdown !== "string" || opts.markdown.trim().length === 0)) {
      throw new GabrielError("INVALID_ARGUMENT", "chat.send: `markdown` must be a non-empty string");
    }
    if (ctxSignal?.aborted) throw new GabrielError("CANCELLED", "context cancelled before send");
    const attribution = this.attributionFor(opts.attribution, channel, opts.threadTs);
    this.hooks.beforeAutoWrite(channel, opts.threadTs);
    const autoChunk = opts.autoChunk !== false;
    const budget = budgetFor(attribution);
    const pieces = opts.markdown !== undefined && autoChunk ? chunkMarkdown(opts.markdown, budget, Math.min(DEFAULT_CHUNK_MIN, Math.floor(budget * 0.7))) : [opts.markdown];
    const priority: SendPriority = opts.priority ?? "normal";

    const result = await this.hooks.withUnreadGuard(channel, opts.preserveUnreadCursor === true, () =>
      this.inChannelOrder(channel, async () => {
        const chunkTs: string[] = [];
        for (const piece of pieces) {
          const posted = await this.postWithResplit(
            { channel, ...(piece !== undefined ? { markdown: piece } : { blocks: opts.blocks! }), threadTs: opts.threadTs, broadcast: opts.broadcast, attribution },
            priority,
            autoChunk,
            budget,
            ctxSignal,
          );
          chunkTs.push(...posted);
        }
        return { channel, ts: chunkTs[0]!, chunkTs };
      }),
    );
    if (opts.threadTs) this.hooks.noteThreadActivity(channel, opts.threadTs);
    return result;
  }

  async update(opts: UpdateOptions): Promise<{ channel: string; ts: string }> {
    const channel = assertChannelId(opts.channel);
    const ts = assertTs(opts.ts);
    if ((opts.markdown === undefined) === (opts.blocks === undefined)) {
      throw new GabrielError("INVALID_ARGUMENT", "chat.update: pass exactly one of `markdown` or `blocks`");
    }
    const attribution = this.attributionFor(opts.attribution, channel, undefined);
    await this.rawUpdate(channel, ts, opts.markdown, opts.blocks, "normal", attribution);
    return { channel, ts };
  }

  async delete(opts: { channel: string; ts: string }): Promise<void> {
    const channel = assertChannelId(opts.channel);
    const ts = assertTs(opts.ts);
    await this.withNotFoundRetry(ts, () => this.core.callWebApi("chat.delete", { channel, ts }, { reason: "delete_message" }));
  }

  /** Sends a typing indicator over the WebSocket, throttled to once per 3s per location. */
  async sendTyping(opts: { channel: string; threadTs?: string }): Promise<void> {
    const channel = assertChannelId(opts.channel);
    const key = `${channel}:${opts.threadTs ?? ""}`;
    const last = this.typingAt.get(key);
    if (last !== undefined && Date.now() - last < 3_000) return;
    this.typingAt.set(key, Date.now());
    try {
      this.core.sendWsFrame({ type: "user_typing", channel, ...(opts.threadTs ? { thread_ts: opts.threadTs } : {}) });
    } catch (err) {
      this.logger.debug({ err: String(err) }, "typing indicator skipped (socket not connected)");
    }
  }

  async createStream(opts: CreateStreamOptions, linkedSignal?: AbortSignal): Promise<StreamController> {
    const channel = assertChannelId(opts.channel);
    if (opts.threadTs !== undefined) assertTs(opts.threadTs, "threadTs");
    const attribution = this.attributionFor(opts.attribution, channel, opts.threadTs);
    this.hooks.beforeAutoWrite(channel, opts.threadTs);
    const initial = opts.initialMarkdown && opts.initialMarkdown.trim() ? opts.initialMarkdown : "…";
    const budget = budgetFor(attribution);
    const post = (markdown: string, threadTs?: string) =>
      this.hooks.withUnreadGuard(channel, opts.preserveUnreadCursor === true, () =>
        this.inChannelOrder(channel, async () => {
          const [ts] = await this.postWithResplit({ channel, markdown, threadTs, attribution }, "interactive", false, budget, linkedSignal);
          return ts!;
        }),
      );
    const firstTs = await post(initial, opts.threadTs);
    if (opts.threadTs) this.hooks.noteThreadActivity(channel, opts.threadTs);
    const stream: StreamControllerImpl = new StreamControllerImpl(
      firstTs,
      {
        channel,
        ...(opts.threadTs ? { threadTs: opts.threadTs } : {}),
        budget,
        minIntervalMs: this.streamMinIntervalMs,
        ...(linkedSignal ? { linkedSignal } : {}),
      },
      {
        post: (markdown, o) => post(markdown, o.threadTs),
        update: (ts, markdown) => this.rawUpdate(channel, ts, markdown, undefined, "stream_update", attribution),
      },
      this.bucket,
      this.registry,
      this.logger,
      (s) => this.streams.delete(s),
    );
    this.streams.add(stream);
    return stream;
  }

  /** Interrupts all unfinished streams (graceful shutdown). */
  async interruptAll(): Promise<void> {
    await Promise.all([...this.streams].map((s) => s.interrupt(this.interruptedNotice)));
  }

  /** Waits for all queued channel sends to finish. */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.channelTails.values()]);
  }

  private inChannelOrder<T>(channel: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.channelTails.get(channel) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    this.channelTails.set(channel, tail);
    void tail.then(() => {
      if (this.channelTails.get(channel) === tail) this.channelTails.delete(channel);
    });
    return run;
  }

  private async postWithResplit(
    msg: OutgoingMessage,
    priority: SendPriority,
    autoChunk: boolean,
    budget: number,
    signal?: AbortSignal,
  ): Promise<string[]> {
    try {
      return [await this.postOne(msg, priority, signal)];
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (autoChunk && msg.markdown !== undefined && (code === "MSG_TOO_LONG" || code === "MSG_BLOCKS_TOO_LONG") && budget > 500) {
        const next = Math.floor(budget * 0.8);
        const pieces = chunkMarkdown(msg.markdown, next, Math.min(DEFAULT_CHUNK_MIN, Math.floor(next * 0.7)));
        if (pieces.length === 1 && budget < 2000) throw err;
        const out: string[] = [];
        for (const p of pieces) out.push(...(await this.postWithResplit({ ...msg, markdown: p }, priority, autoChunk, next, signal)));
        return out;
      }
      throw err;
    }
  }

  private async postOne(
    msg: OutgoingMessage,
    priority: SendPriority,
    signal?: AbortSignal,
  ): Promise<string> {
    const clientMsgId = randomUUID();
    this.registry.registerClientMsgId(clientMsgId);
    const deadline = AbortSignal.timeout(this.itemDeadlineMs);
    const combined = anySignal(deadline, signal);
    const queuedAt = Date.now();
    const attempts: RequestAttempt[] = [];
    let queuedMs: number | undefined;
    const missedDeadline = (cause: unknown) => {
      const waited = `waited ${((queuedMs ?? Date.now() - queuedAt) / 1000).toFixed(1)}s for a send slot`;
      const where = queuedMs === undefined ? `${waited} and never got one` : `${waited}; ${describeAttempts(attempts)}`;
      return new GabrielError("NETWORK_TIMEOUT", `chat.postMessage exceeded itemDeadlineMs (${this.itemDeadlineMs}ms): ${where}`, { cause, attempts });
    };
    let release: () => void;
    try {
      release = await this.semaphore.acquire(priority, combined);
    } catch (err) {
      if (deadline.aborted && !signal?.aborted) throw missedDeadline(err);
      throw err;
    }
    queuedMs = Date.now() - queuedAt;
    try {
      const fields: Record<string, unknown> = {
        channel: msg.channel,
        type: "message",
        client_msg_id: clientMsgId,
        include_channel_perm_error: true,
        unfurl: "[]",
        ...bodyFields(msg.markdown, msg.blocks, msg.attribution),
      };
      if (msg.threadTs) {
        fields.thread_ts = msg.threadTs;
        if (msg.broadcast) fields.reply_broadcast = true;
      }
      let res: { ts?: string; message?: Record<string, unknown> };
      try {
        res = await this.core.callWebApi("chat.postMessage", fields, { reason: "webapp_message_send", signal: combined, attempts });
      } catch (err) {
        // Dual-channel confirmation: if the WebSocket already delivered our message, the send succeeded.
        const echoed = this.echoes.get(clientMsgId);
        const code = (err as { code?: string }).code;
        if (echoed && (code === "NETWORK_TIMEOUT" || code === "SERVER_ERROR" || code === "CANCELLED")) {
          this.registry.registerSentTs(echoed);
          return echoed;
        }
        if (deadline.aborted && !signal?.aborted) throw missedDeadline(err);
        throw err;
      }
      const ts = res.ts ?? (typeof res.message?.ts === "string" ? res.message.ts : undefined);
      if (!ts || !isTs(ts)) throw new GabrielError("SLACK_API_ERROR", "chat.postMessage returned no ts");
      this.registry.registerSentTs(ts);
      if (res.message) this.registry.registerWrittenHash(ts, contentHash(res.message));
      this.sentAt.set(ts, Date.now());
      return ts;
    } finally {
      release();
    }
  }

  private async rawUpdate(
    channel: string,
    ts: string,
    markdown: string | undefined,
    blocks: unknown[] | undefined,
    priority: SendPriority,
    attribution: RenderedAttribution | null,
  ): Promise<void> {
    this.registry.registerPendingEdit(ts);
    const release = await this.semaphore.acquire(priority, AbortSignal.timeout(this.itemDeadlineMs));
    try {
      const fields: Record<string, unknown> = { channel, ts, skip_dlp_user_warning: false, ...bodyFields(markdown, blocks, attribution) };
      const res = await this.withNotFoundRetry(ts, () =>
        this.core.callWebApi<{ message?: Record<string, unknown> }>("chat.update", fields, { reason: "saveMessageEdit" }),
      );
      if (res.message) this.registry.registerWrittenHash(ts, contentHash(res.message));
    } finally {
      release();
    }
  }

  /** Retries `message_not_found` every 175ms (max 10) only within 2s of the message's creation. */
  private async withNotFoundRetry<T>(ts: string, fn: () => Promise<T>): Promise<T> {
    const createdAt = this.sentAt.get(ts) ?? tsToMs(ts);
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        const raw = (err as { rawSlackError?: string }).rawSlackError;
        if (raw !== "message_not_found") throw err;
        if (Date.now() - createdAt > CHAT_WINDOW_MS || attempt >= NOT_FOUND_RETRIES) throw err;
        await sleep(NOT_FOUND_RETRY_MS);
      }
    }
  }
}
