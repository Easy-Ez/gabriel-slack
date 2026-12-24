import type { RawWsFrame } from "../core/types.js";
import type { GabrielCore } from "../core/core.js";
import type { ConnectionGapEvent } from "../events/types.js";
import type { StateStore } from "../state/store.js";
import { GabrielError } from "../errors.js";
import type { Logger } from "../util/logger.js";
import { compareTs, isChannelId, isTs, maxTs } from "../util/validate.js";
import { batchMessageIds, type ChannelsApi } from "./apis.js";

interface Lane {
  inflight: Set<string>;
  pinned: Set<string>;
  completed: Set<string>;
  wm?: string;
  dirty: boolean;
}

function minOf(sets: Array<Set<string>>): string | undefined {
  let min: string | undefined;
  for (const set of sets) for (const ts of set) if (min === undefined || compareTs(ts, min) < 0) min = ts;
  return min;
}

/**
 * Sliding low-watermarks (spec/behavior.md §10): advanced only by `message.created`,
 * held back by in-flight and overflow-pinned events, persisted with max-merge.
 */
export class WatermarkTracker {
  private readonly lanes = new Map<string, Lane>();
  /**
   * Activity list: threads this client wrote in or subscribed to (bounded LRU), with the time of
   * the thread's last activity (write, subscription or reply received), epoch ms.
   */
  private readonly watchedThreads = new Map<string, { channel: string; threadTs: string; lastActiveAt: number }>();
  /** Explicit list: local-only `threads.watch()`; never evicted by the LRU. */
  private readonly explicitThreads = new Map<string, { channel: string; threadTs: string }>();
  /** Thread watermark keys to delete from the store on the next flush. */
  private readonly droppedThreadMarks = new Set<string>();
  private flushTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: StateStore,
    private readonly teamId: () => string,
    private readonly watchedThreadsLimit: number,
    private readonly logger: Logger,
    private readonly maxExplicitThreadWatches = 500,
    opts: { watchedThreadsMaxAgeMs?: number; now?: () => number } = {},
  ) {
    this.maxAgeMs = normalizeMaxAge(opts.watchedThreadsMaxAgeMs);
    this.now = opts.now ?? Date.now;
  }

  /** Activity-list threads idle for longer leave the list; undefined: count-based LRU only. */
  private readonly maxAgeMs: number | undefined;
  private readonly now: () => number;

  private lane(key: string): Lane {
    let l = this.lanes.get(key);
    if (!l) this.lanes.set(key, (l = { inflight: new Set(), pinned: new Set(), completed: new Set(), dirty: false }));
    return l;
  }

  /**
   * `threadOnly`: replies fetched directly from a thread (not part of channel history) move only
   * the thread's lane, so they never start or advance channel-history recovery.
   */
  private keysFor(channel: string, threadTs?: string, threadOnly = false): string[] {
    const keys = threadOnly ? [] : [`c:${channel}`];
    if (threadTs && this.isThreadWatched(channel, threadTs)) keys.push(`t:${channel}:${threadTs}`);
    return keys;
  }

  begin(channel: string, ts: string, threadTs?: string, threadOnly = false): void {
    for (const k of this.keysFor(channel, threadTs, threadOnly)) this.lane(k).inflight.add(ts);
    if (threadTs) this.noteReply(channel, threadTs, ts);
  }

  /** A message of an activity-list thread arrived: its last activity becomes the message time. */
  private noteReply(channel: string, threadTs: string, ts: string): void {
    const entry = this.watchedThreads.get(`${channel}:${threadTs}`);
    if (!entry) return;
    // Slack's clock may run ahead of ours: never later than now.
    const at = Math.min(this.now(), Math.floor(Number(ts) * 1000));
    if (at > entry.lastActiveAt) entry.lastActiveAt = at;
  }

  complete(channel: string, ts: string, threadTs?: string, threadOnly = false): void {
    for (const k of this.keysFor(channel, threadTs, threadOnly)) {
      const l = this.lane(k);
      l.inflight.delete(ts);
      l.completed.add(ts);
      this.advance(l);
    }
    this.scheduleFlush();
  }

  /** Overflow: keeps the watermark below `ts` until a gap recovery re-delivers it. */
  pin(channel: string, ts: string, threadTs?: string, threadOnly = false): void {
    for (const k of this.keysFor(channel, threadTs, threadOnly)) {
      const l = this.lane(k);
      l.inflight.delete(ts);
      l.pinned.add(ts);
    }
  }

  /** Clears overflow pins of a channel and of its watched threads (after a recovery refetched them). */
  unpinAll(channel: string): void {
    for (const [key, l] of this.lanes) {
      if (key !== `c:${channel}` && !key.startsWith(`t:${channel}:`)) continue;
      if (l.pinned.size === 0) continue;
      l.pinned.clear();
      this.advance(l);
    }
  }

  hasPinned(): boolean {
    for (const l of this.lanes.values()) if (l.pinned.size > 0) return true;
    return false;
  }

  private advance(l: Lane): void {
    const minPending = minOf([l.inflight, l.pinned]);
    let best: string | undefined;
    for (const ts of [...l.completed]) {
      if (minPending === undefined || compareTs(ts, minPending) < 0) {
        best = maxTs(best, ts);
        l.completed.delete(ts);
      }
    }
    if (best !== undefined && (l.wm === undefined || compareTs(best, l.wm) > 0)) {
      l.wm = best;
      l.dirty = true;
    }
  }

  channelWatermarks(): Map<string, string> {
    const out = new Map<string, string>();
    for (const [k, l] of this.lanes) {
      if (!k.startsWith("c:")) continue;
      // Pinned (dropped) events force recovery from just before the earliest drop.
      const pinnedMin = minOf([l.pinned]);
      const wm = l.wm;
      if (wm !== undefined) out.set(k.slice(2), pinnedMin !== undefined && compareTs(pinnedMin, wm) <= 0 ? pinnedMin : wm);
    }
    return out;
  }

  threadWatermarks(): Array<{ channel: string; threadTs: string; wm: string }> {
    this.expireThreads();
    const out: Array<{ channel: string; threadTs: string; wm: string }> = [];
    const seen = new Set<string>();
    for (const list of [this.explicitThreads, this.watchedThreads]) {
      for (const [key, { channel, threadTs }] of list) {
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ channel, threadTs, wm: this.threadWatermark(channel, threadTs) });
      }
    }
    return out;
  }

  threadWatermark(channel: string, threadTs: string): string {
    return this.lanes.get(`t:${channel}:${threadTs}`)?.wm ?? threadTs;
  }

  /**
   * Removes activity-list threads whose last activity is older than `watchedThreadsMaxAgeMs`
   * (spec/behavior.md §10.1). Their stored watermark goes too, unless the explicit list holds them.
   */
  expireThreads(): void {
    if (this.maxAgeMs === undefined) return;
    const cutoff = this.now() - this.maxAgeMs;
    let expired = 0;
    for (const [key, t] of this.watchedThreads) {
      if (t.lastActiveAt >= cutoff) continue;
      this.watchedThreads.delete(key);
      this.dropThreadLane(key);
      expired++;
    }
    if (expired > 0) {
      this.logger.debug({ expired }, "watched threads expired");
      this.scheduleFlush();
    }
  }

  /** Adds a thread to the bounded LRU of threads whose replies are recovered directly. */
  watchThread(channel: string, threadTs: string): void {
    const key = `${channel}:${threadTs}`;
    this.watchedThreads.delete(key);
    this.watchedThreads.set(key, { channel, threadTs, lastActiveAt: this.now() });
    this.expireThreads(); // after the refresh: a thread written in again keeps its watermark
    while (this.watchedThreads.size > this.watchedThreadsLimit) {
      const oldest = this.watchedThreads.keys().next().value as string;
      this.watchedThreads.delete(oldest);
      this.dropThreadLane(oldest);
    }
    this.scheduleFlush();
  }

  unwatchThread(channel: string, threadTs: string): void {
    const key = `${channel}:${threadTs}`;
    this.watchedThreads.delete(key);
    this.dropThreadLane(key);
    this.scheduleFlush();
  }

  /**
   * Adds a thread to the explicit (local-only) list. Its watermark becomes the newer of the
   * current one and `after` (default: the root). Throws when a new thread exceeds the bound.
   */
  watchExplicit(channel: string, threadTs: string, after?: string): void {
    const key = `${channel}:${threadTs}`;
    if (!this.explicitThreads.has(key) && this.explicitThreads.size >= this.maxExplicitThreadWatches) {
      throw new GabrielError(
        "SUBSCRIPTION_CAP_EXCEEDED",
        `explicit thread watches would reach ${this.explicitThreads.size + 1} (> ${this.maxExplicitThreadWatches})`,
      );
    }
    this.explicitThreads.set(key, { channel, threadTs });
    const lane = this.lane(`t:${key}`);
    const initial = maxTs(threadTs, after) as string;
    if (lane.wm === undefined || compareTs(initial, lane.wm) > 0) {
      lane.wm = initial;
      lane.dirty = true;
    }
    this.scheduleFlush();
  }

  unwatchExplicit(channel: string, threadTs: string): void {
    const key = `${channel}:${threadTs}`;
    if (!this.explicitThreads.delete(key)) return;
    this.dropThreadLane(key);
    this.scheduleFlush();
  }

  explicitWatches(): Array<{ channel: string; threadTs: string; watermark: string }> {
    return [...this.explicitThreads.values()].map(({ channel, threadTs }) => ({ channel, threadTs, watermark: this.threadWatermark(channel, threadTs) }));
  }

  isExplicitlyWatched(channel: string, threadTs: string): boolean {
    return this.explicitThreads.has(`${channel}:${threadTs}`);
  }

  isThreadWatched(channel: string, threadTs: string): boolean {
    const key = `${channel}:${threadTs}`;
    return this.watchedThreads.has(key) || this.explicitThreads.has(key);
  }

  /** Clears overflow pins of one thread lane after its replies were refetched. */
  unpinThread(channel: string, threadTs: string): void {
    const l = this.lanes.get(`t:${channel}:${threadTs}`);
    if (!l || l.pinned.size === 0) return;
    l.pinned.clear();
    this.advance(l);
  }

  /** Forgets a thread's lane and stored watermark once neither list holds the thread. */
  private dropThreadLane(key: string): void {
    if (this.watchedThreads.has(key) || this.explicitThreads.has(key)) return;
    this.lanes.delete(`t:${key}`);
    this.droppedThreadMarks.add(key);
  }

  async load(): Promise<void> {
    const prefix = `gabriel:wm:${this.teamId()}:`;
    for (const key of await this.store.keys(prefix)) {
      const value = await this.store.get(key);
      if (!value || !isTs(value)) continue;
      const lane = this.lane(key.slice(prefix.length));
      lane.wm = maxTs(lane.wm, value);
    }
    const raw = await this.store.get(`gabriel:threads:${this.teamId()}`);
    if (raw) {
      try {
        const loadedAt = this.now();
        for (const t of JSON.parse(raw) as Array<{ channel: string; threadTs: string; lastActiveAt?: unknown }>) {
          if (typeof t.channel !== "string" || !isTs(t.threadTs)) continue;
          // Lists written before 0.14 carry no time: count them as active when loaded.
          const lastActiveAt = typeof t.lastActiveAt === "number" && Number.isFinite(t.lastActiveAt) ? Math.min(t.lastActiveAt, loadedAt) : loadedAt;
          this.watchedThreads.set(`${t.channel}:${t.threadTs}`, { channel: t.channel, threadTs: t.threadTs, lastActiveAt });
        }
      } catch {
        this.logger.warn({}, "ignoring corrupt watched-thread list");
      }
    }
    const explicit = await this.store.get(`gabriel:watches:${this.teamId()}`);
    if (explicit) {
      try {
        for (const t of JSON.parse(explicit) as Array<{ channel: string; threadTs: string }>) {
          if (typeof t.channel === "string" && isTs(t.threadTs)) this.explicitThreads.set(`${t.channel}:${t.threadTs}`, { channel: t.channel, threadTs: t.threadTs });
        }
      } catch {
        this.logger.warn({}, "ignoring corrupt explicit thread-watch list");
      }
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush().catch((err) => this.logger.warn({ err: String(err) }, "watermark flush failed"));
    }, 1_000);
    this.flushTimer.unref?.();
  }

  async flush(): Promise<void> {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    const team = this.teamId();
    // Deletions first: a thread dropped and watched again starts from its new watermark.
    const dropped = [...this.droppedThreadMarks];
    this.droppedThreadMarks.clear();
    await Promise.all(dropped.map((key) => this.store.delete(`gabriel:wm:${team}:t:${key}`)));
    const writes: Array<Promise<unknown>> = [];
    for (const [k, l] of this.lanes) {
      if (!l.dirty || l.wm === undefined) continue;
      l.dirty = false;
      writes.push(this.store.maxMergeTs(`gabriel:wm:${team}:${k}`, l.wm));
    }
    writes.push(this.store.set(`gabriel:threads:${team}`, JSON.stringify([...this.watchedThreads.values()])));
    writes.push(this.store.set(`gabriel:watches:${team}`, JSON.stringify([...this.explicitThreads.values()])));
    await Promise.all(writes);
  }
}

/** Default and bounds of `recovery.maxConcurrentReads` (spec/behavior.md §10). */
export const DEFAULT_RECOVERY_CONCURRENCY = 3;
export const MAX_RECOVERY_CONCURRENCY = 16;

/** `recovery.maxConcurrentReads` → an integer in 1..16; anything that is not a number → 3. */
export function normalizeRecoveryConcurrency(value: unknown): number {
  if (typeof value !== "number" || Number.isNaN(value)) return DEFAULT_RECOVERY_CONCURRENCY;
  return Math.min(MAX_RECOVERY_CONCURRENCY, Math.max(1, Math.floor(value)));
}

/** `recovery.watchedThreadsMaxAgeMs` → a positive finite age, or undefined (no time limit). */
export function normalizeMaxAge(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Runs a request once a slot is free; at most `limit` run at once, started in call order. */
export type ReadGate = <T>(fn: () => Promise<T>) => Promise<T>;

const ungated: ReadGate = (fn) => fn();

export function createReadGate(limit: number): ReadGate {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (fn) => {
    if (active < limit) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve)); // the slot is handed over
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

export interface ThreadFetchResult {
  /** Replies newer than the watermark, as raw message frames (root excluded). */
  frames: RawWsFrame[];
  /** Why the fetch stopped early; frames fetched before that are still returned. */
  failure?: "page_limit" | "rate_limited" | "api_error";
  /** The failure is `thread_not_found`: the root and every reply are deleted. */
  threadNotFound?: boolean;
}

const reasonOf = (err: unknown) => ((err as { code?: string }).code === "RATE_LIMITED" ? "rate_limited" : "api_error") as "rate_limited" | "api_error";

/** `conversations.replies(oldest = wm, inclusive = false)`, bounded pages. Never throws. */
export async function fetchThreadReplies(
  core: GabrielCore,
  t: { channel: string; threadTs: string; wm: string },
  maxPages: number,
  gate: ReadGate = ungated,
): Promise<ThreadFetchResult> {
  const frames: RawWsFrame[] = [];
  let cursor: string | undefined;
  let pages = 0;
  try {
    do {
      const page = cursor;
      const res = await gate(() =>
        core.callWebApi<{ messages?: Array<Record<string, unknown>>; has_more?: boolean; response_metadata?: { next_cursor?: string } }>(
          "conversations.replies",
          { channel: t.channel, ts: t.threadTs, oldest: t.wm, inclusive: false, limit: 100, include_tombstones: true, ...(page ? { cursor: page } : {}) },
          { reason: "history-api/fetchReplies" },
        ),
      );
      pages++;
      for (const m of res.messages ?? []) {
        if (typeof m.ts !== "string" || m.ts === t.threadTs || compareTs(m.ts, t.wm) <= 0) continue;
        frames.push({ ...m, type: "message", channel: t.channel });
      }
      cursor = res.has_more ? res.response_metadata?.next_cursor || undefined : undefined;
      if (cursor && pages >= maxPages) return { frames, failure: "page_limit" };
    } while (cursor);
    return { frames };
  } catch (err) {
    return { frames, failure: reasonOf(err), threadNotFound: (err as { rawSlackError?: string }).rawSlackError === "thread_not_found" };
  }
}

/**
 * `fetchThreadReplies` for gap recovery: a thread deleted as a whole has nothing (more) to recover,
 * so it is not a failure (spec/behavior.md §10). Replies read before the error are kept.
 */
async function recoverThreadReplies(...args: Parameters<typeof fetchThreadReplies>): Promise<ThreadFetchResult> {
  const res = await fetchThreadReplies(...args);
  return res.threadNotFound ? { frames: res.frames } : res;
}

export interface RecoveryResult {
  frames: RawWsFrame[];
  /** Frames fetched from extra threads: delivered once, never moving a watermark. */
  untracked: WeakSet<RawWsFrame>;
  gap: Omit<ConnectionGapEvent, "type" | "eventId" | "cause">;
}

/** A thread to read once during a blocking recovery: replies with `ts > after`. */
export interface ExtraThread {
  channel: string;
  threadTs: string;
  after: string;
}

/**
 * Validates the threads returned by `recovery.extraThreads` (spec/behavior.md §10.3): drops
 * malformed entries and threads already watched, merges duplicates (the older `after` wins),
 * and keeps at most `max`.
 */
export function selectExtraThreads(
  raw: unknown,
  marks: WatermarkTracker,
  max: number,
  logger: Logger,
): { threads: ExtraThread[]; truncated: boolean } {
  if (!Array.isArray(raw)) {
    if (raw !== undefined && raw !== null) logger.warn({}, "recovery.extraThreads did not return an array; ignored");
    return { threads: [], truncated: false };
  }
  const byKey = new Map<string, ExtraThread>();
  let invalid = 0;
  for (const item of raw as unknown[]) {
    const t = item as Partial<ExtraThread> | null;
    if (!t || typeof t !== "object" || !isChannelId(t.channel) || !isTs(t.threadTs) || !isTs(t.after)) {
      invalid++;
      continue;
    }
    if (marks.isThreadWatched(t.channel, t.threadTs)) continue; // recovered from its own watermark
    const key = `${t.channel}:${t.threadTs}`;
    const prev = byKey.get(key);
    if (!prev || compareTs(t.after, prev.after) < 0) byKey.set(key, { channel: t.channel, threadTs: t.threadTs, after: t.after });
  }
  if (invalid > 0) logger.warn({ invalid }, "recovery.extraThreads returned invalid entries; dropped");
  const all = [...byKey.values()];
  const limit = Math.max(0, Math.floor(max));
  if (all.length <= limit) return { threads: all, truncated: false };
  logger.warn({ requested: all.length, limit }, "recovery.extraThreads exceeds maxExtraThreads; truncated");
  return { threads: all.slice(0, limit), truncated: true };
}

/**
 * The newest reply of each thread, read from its root with `messages.list` (batched: at most 50
 * roots and 20 channels per call). A thread missing from the result (root not returned, no
 * `latest_reply`, failed call) has no signal and must be read. Never throws.
 */
async function latestReplies(
  core: GabrielCore,
  threads: ReadonlyArray<{ channel: string; threadTs: string }>,
  gate: ReadGate,
  logger: Logger,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (threads.length === 0) return out;
  const wanted = new Map<string, string[]>();
  for (const t of threads) wanted.set(t.channel, [...(wanted.get(t.channel) ?? []), t.threadTs]);
  await Promise.all(
    batchMessageIds(wanted).map(async (ids) => {
      try {
        const res = await gate(() =>
          core.callWebApi<{ messages_data?: Record<string, { messages?: Array<Record<string, unknown>> }> }>(
            "messages.list",
            { message_ids: [...ids].map(([channel, timestamps]) => ({ channel, timestamps })), org_wide_aware: true, cached_latest_updates: "{}" },
            { reason: "messages-ufm" },
          ),
        );
        for (const [channel, data] of Object.entries(res.messages_data ?? {})) {
          for (const m of data.messages ?? []) {
            if (!isTs(m.ts) || m.thread_ts !== m.ts || !isTs(m.latest_reply)) continue;
            out.set(`${channel}:${m.ts}`, m.latest_reply);
          }
        }
      } catch (err) {
        logger.warn({ err: String(err) }, "messages.list failed; reading those threads without a latest-reply check");
      }
    }),
  );
  return out;
}

interface ChannelRead {
  frames: RawWsFrame[];
  pageLimit: boolean;
  failure?: "rate_limited" | "api_error";
}

/** `conversations.history(oldest = wm)` of one channel; pages one after another. Never throws. */
async function readChannel(channels: ChannelsApi, channel: string, wm: string, maxPages: number, gate: ReadGate): Promise<ChannelRead> {
  const frames: RawWsFrame[] = [];
  let cursor: string | undefined;
  let pages = 0;
  try {
    do {
      const page = cursor;
      const res = await gate(() => channels.rawHistory({ channel, oldest: wm, inclusive: false, limit: 100, ...(page ? { cursor: page } : {}) }));
      pages++;
      for (const m of res.messages) {
        if (typeof m.ts !== "string" || compareTs(m.ts, wm) <= 0) continue;
        frames.push({ ...m, type: "message", channel });
      }
      cursor = res.hasMore ? res.nextCursor : undefined;
      if (cursor && pages >= maxPages) return { frames, pageLimit: true };
    } while (cursor);
    return { frames, pageLimit: false };
  } catch (err) {
    return { frames, pageLimit: false, failure: reasonOf(err) };
  }
}

export interface RecoverGapOptions {
  maxPagesPerChannel: number;
  /** Read requests in flight at once, across channels and threads (default 3). */
  maxConcurrentReads?: number;
  logger: Logger;
  extraThreads?: { threads: ExtraThread[]; truncated: boolean };
  /** Pool shared with other reads of the same recovery; default: one of `maxConcurrentReads` slots. */
  gate?: ReadGate;
}

/**
 * Gap recovery: `client.counts` → per-channel `conversations.history(oldest=wm)`
 * paged towards older messages, plus direct `conversations.replies` for watched threads
 * (plain thread replies never appear in channel history) and extra threads. Threads whose root
 * reports no reply newer than the watermark (`messages.list`) are not read. Every read goes
 * through one pool of `maxConcurrentReads` slots; the results are assembled in the same order as
 * a sequential recovery.
 */
export async function recoverGap(core: GabrielCore, channels: ChannelsApi, marks: WatermarkTracker, opts: RecoverGapOptions): Promise<RecoveryResult> {
  const frames: RawWsFrame[] = [];
  const untracked = new WeakSet<RawWsFrame>();
  const gap: RecoveryResult["gap"] = {
    recovered: true,
    recoveredCount: 0,
    channelsRecovered: [],
    threadsRecovered: [],
    truncated: false,
    unrecovered: [],
  };
  const wms = marks.channelWatermarks();
  const watched = marks.threadWatermarks();
  const tracked = wms.size > 0 || watched.length > 0;
  const extra = opts.extraThreads ?? { threads: [], truncated: false };
  if (!tracked && extra.threads.length === 0) return { frames, untracked, gap };
  const gate = opts.gate ?? createReadGate(normalizeRecoveryConcurrency(opts.maxConcurrentReads));

  let latestByChannel = new Map<string, string>();
  if (tracked) {
    try {
      const counts = await gate(() => core.callWebApi<Record<string, Array<{ id?: string; latest?: string }>>>("client.counts", {}, { reason: "fetchClientCountsOnConnect" }));
      for (const group of ["channels", "mpims", "ims"]) {
        for (const c of counts[group] ?? []) if (c.id && c.latest && isTs(c.latest)) latestByChannel.set(c.id, c.latest);
      }
    } catch (err) {
      opts.logger.warn({ err: String(err) }, "client.counts failed; probing every tracked channel");
      latestByChannel = new Map();
    }
  }

  const toRead = [...wms].filter(([channel, wm]) => {
    const latest = latestByChannel.get(channel);
    return !(latestByChannel.size > 0 && (latest === undefined || compareTs(latest, wm) <= 0));
  });
  const channelReads = Promise.all(toRead.map(([channel, wm]) => readChannel(channels, channel, wm, opts.maxPagesPerChannel, gate)));
  const latest = latestReplies(core, [...watched, ...extra.threads], gate, opts.logger);
  const readThread = async (t: { channel: string; threadTs: string; wm: string }): Promise<ThreadFetchResult> => {
    const newest = (await latest).get(`${t.channel}:${t.threadTs}`);
    if (newest !== undefined && compareTs(newest, t.wm) <= 0) return { frames: [] }; // nothing newer
    return recoverThreadReplies(core, t, opts.maxPagesPerChannel, gate);
  };
  const threadReads = Promise.all(watched.map(readThread));
  const extraReads = Promise.all(extra.threads.map((t) => readThread({ channel: t.channel, threadTs: t.threadTs, wm: t.after })));
  const [channelResults, threadResults, extraResults] = await Promise.all([channelReads, threadReads, extraReads]);

  let minFrom: string | undefined;
  let maxTo: string | undefined;
  toRead.forEach(([channel, wm], i) => {
    const res = channelResults[i]!;
    for (const f of res.frames) {
      frames.push(f);
      maxTo = maxTs(maxTo, String(f.ts));
    }
    if (res.failure) {
      gap.unrecovered.push({ channel, fromTs: wm, reason: res.failure });
      return;
    }
    if (res.pageLimit) {
      gap.truncated = true;
      gap.unrecovered.push({ channel, fromTs: wm, reason: "page_limit" });
    }
    if (res.frames.length > 0) gap.channelsRecovered.push(channel);
    minFrom = minFrom === undefined || compareTs(wm, minFrom) < 0 ? wm : minFrom;
  });

  watched.forEach((t, i) => {
    const res = threadResults[i]!;
    frames.push(...res.frames);
    if (res.frames.length > 0 && (!res.failure || res.failure === "page_limit")) gap.threadsRecovered.push({ channel: t.channel, threadTs: t.threadTs });
    if (res.failure) {
      if (res.failure === "page_limit") gap.truncated = true;
      gap.unrecovered.push({ channel: t.channel, threadTs: t.threadTs, fromTs: t.wm, reason: res.failure });
    }
  });

  // Extra threads (read once, not watched) never move a watermark: replies the tracked ranges
  // already returned (e.g. broadcasts) are skipped, once every tracked read has finished.
  if (extra.truncated) gap.truncated = true;
  const have = new Set(frames.map((f) => `${String(f.channel)}:${String(f.ts)}`));
  extra.threads.forEach((t, i) => {
    const res = extraResults[i]!;
    for (const f of res.frames) {
      const key = `${t.channel}:${String(f.ts)}`;
      if (have.has(key)) continue;
      have.add(key);
      untracked.add(f);
      frames.push(f);
    }
    if (res.frames.length > 0 && (!res.failure || res.failure === "page_limit")) gap.threadsRecovered.push({ channel: t.channel, threadTs: t.threadTs });
    if (res.failure) {
      if (res.failure === "page_limit") gap.truncated = true;
      gap.unrecovered.push({ channel: t.channel, threadTs: t.threadTs, fromTs: t.after, reason: res.failure });
    }
  });

  frames.sort((a, b) => compareTs(String(a.ts), String(b.ts)));
  gap.recoveredCount = frames.length;
  gap.recovered = gap.unrecovered.length === 0;
  if (minFrom) gap.fromTs = minFrom;
  if (maxTo) gap.toTs = maxTo;
  return { frames, untracked, gap };
}
