import type { GabrielCore } from "../core/core.js";
import type { RawWsFrame } from "../core/types.js";
import type { StateStore } from "../state/store.js";
import type { Logger } from "../util/logger.js";
import { compareTs, isChannelId, isTs } from "../util/validate.js";
import { batchMessageIds } from "./apis.js";
import type { ReadGate } from "./recovery.js";

/** Default and upper bound of `recovery.recentMessagesLimit` (spec/behavior.md §10.4). */
export const DEFAULT_RECENT_MESSAGES = 200;
export const MAX_RECENT_MESSAGES = 1_000;

/** `recovery.recentMessagesLimit` → an integer in 0..1000; anything that is not a number → 200. */
export function normalizeRecentLimit(value: unknown): number {
  if (typeof value !== "number" || Number.isNaN(value)) return DEFAULT_RECENT_MESSAGES;
  return Math.min(MAX_RECENT_MESSAGES, Math.max(0, Math.floor(value)));
}

interface RecentMessage {
  channel: string;
  ts: string;
  /** `edited.ts` of the content delivered last; undefined: never edited. */
  editedTs?: string;
  /** Opaque version Slack returned for the message; only ever sent back. */
  version?: string;
}

const editedTsOf = (msg: Record<string, unknown>): string | undefined => {
  const ts = (msg.edited as { ts?: unknown } | null | undefined)?.ts;
  return isTs(ts) ? ts : undefined;
};

/**
 * The last messages delivered to the application, so a cold recovery can find out which of them
 * were edited or deleted while disconnected. Holds timestamps and versions, never content.
 */
export class RecentMessages {
  private readonly items = new Map<string, RecentMessage>();
  private dirty = false;
  private flushTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: StateStore,
    private readonly teamId: () => string,
    private readonly limit: number,
    private readonly logger: Logger,
  ) {}

  /** A `message.created` was delivered. */
  add(channel: string, msg: Record<string, unknown>): void {
    if (this.limit === 0 || !isTs(msg.ts)) return;
    const editedTs = editedTsOf(msg);
    this.put({ channel, ts: msg.ts, ...(editedTs ? { editedTs } : {}) });
    this.changed();
  }

  /** An edit was seen. Returns false when it is not newer than the content already delivered. */
  noteEdit(channel: string, msg: Record<string, unknown>): boolean {
    const item = this.items.get(`${channel}:${String(msg.ts)}`);
    const editedTs = editedTsOf(msg);
    if (!item || !editedTs || (item.editedTs !== undefined && compareTs(editedTs, item.editedTs) <= 0)) return false;
    item.editedTs = editedTs;
    this.changed();
    return true;
  }

  /** An edit or deletion seen earlier was dropped before delivery: the next recovery reports it. */
  missed(channel: string, ts: string): void {
    if (this.limit === 0) return;
    this.put({ channel, ts });
    this.changed();
  }

  noteVersion(channel: string, ts: string, version: unknown): void {
    const item = this.items.get(`${channel}:${ts}`);
    if (!item || typeof version !== "string" || item.version === version) return;
    item.version = version;
    this.changed();
  }

  remove(channel: string, ts: string): boolean {
    if (!this.items.delete(`${channel}:${ts}`)) return false;
    this.changed();
    return true;
  }

  list(): RecentMessage[] {
    return [...this.items.values()];
  }

  async load(): Promise<void> {
    if (this.limit === 0) return;
    const raw = await this.store.get(this.key());
    if (!raw) return;
    try {
      for (const [channel, ts, editedTs, version] of JSON.parse(raw) as unknown[][]) {
        if (!isChannelId(channel) || !isTs(ts)) continue;
        this.put({ channel, ts, ...(isTs(editedTs) ? { editedTs } : {}), ...(typeof version === "string" ? { version } : {}) });
      }
    } catch {
      this.logger.warn({}, "ignoring corrupt recent-message list");
    }
  }

  async flush(): Promise<void> {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (!this.dirty) return;
    this.dirty = false;
    await this.store.set(this.key(), JSON.stringify(this.list().map((m) => [m.channel, m.ts, m.editedTs ?? null, m.version ?? null])));
  }

  private key(): string {
    return `gabriel:recent:${this.teamId()}`;
  }

  private put(item: RecentMessage): void {
    const key = `${item.channel}:${item.ts}`;
    this.items.delete(key);
    this.items.set(key, item);
    while (this.items.size > this.limit) this.items.delete(this.items.keys().next().value as string);
  }

  private changed(): void {
    this.dirty = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush().catch((err) => this.logger.warn({ err: String(err) }, "recent-message flush failed"));
    }, 1_000);
    this.flushTimer.unref?.();
  }
}

interface MessagesData {
  messages?: Array<Record<string, unknown>>;
  latest_updates?: Record<string, unknown>;
  unchanged_messages?: unknown[];
}

/**
 * Reads the recent messages again (`messages.list` with the versions known so far, so unchanged
 * ones come back as a timestamp only) and returns what a gap hid, as `message_changed` /
 * `message_deleted` frames. A version also moves for reactions and replies, so only a newer
 * `edited.ts` counts as an edit. Never throws: a failed call is logged and skipped.
 */
export async function recheckRecent(core: GabrielCore, recent: RecentMessages, gate: ReadGate, logger: Logger): Promise<RawWsFrame[]> {
  const known = recent.list();
  if (known.length === 0) return [];
  const versions = new Map(known.map((m) => [`${m.channel}:${m.ts}`, m.version ?? m.ts]));
  const wanted = new Map<string, string[]>();
  for (const m of known) wanted.set(m.channel, [...(wanted.get(m.channel) ?? []), m.ts]);
  const perBatch = await Promise.all(
    batchMessageIds(wanted).map(async (ids) => {
      const frames: RawWsFrame[] = [];
      // One flat map per call, even across channels: nesting it by channel is `invalid_arguments`.
      const cached: Record<string, string> = {};
      for (const [channel, tss] of ids) for (const ts of tss) cached[ts] ??= versions.get(`${channel}:${ts}`)!;
      let data: Record<string, MessagesData>;
      try {
        const res = await gate(() =>
          core.callWebApi<{ messages_data?: Record<string, MessagesData> }>(
            "messages.list",
            { message_ids: [...ids].map(([channel, timestamps]) => ({ channel, timestamps })), org_wide_aware: true, cached_latest_updates: cached },
            { reason: "messages-ufm" },
          ),
        );
        data = res.messages_data ?? {};
      } catch (err) {
        logger.warn({ err: String(err) }, "messages.list failed; edits made while disconnected may be missed");
        return frames;
      }
      for (const [channel, tss] of ids) {
        const d = data[channel];
        // No lists for a channel: no longer readable, which says nothing about its messages.
        if (!Array.isArray(d?.messages) || !Array.isArray(d.unchanged_messages)) continue;
        const bodies = new Map(d.messages.map((m) => [m.ts, m]));
        const unchanged = new Set(d.unchanged_messages);
        for (const ts of tss) {
          const body = bodies.get(ts);
          if (body && body.subtype !== "tombstone") {
            recent.noteVersion(channel, ts, d.latest_updates?.[ts]);
            if (recent.noteEdit(channel, body)) {
              frames.push({ type: "message", subtype: "message_changed", channel, message: body, ts: editedTsOf(body)!, event_ts: editedTsOf(body)! });
            }
          } else if (!unchanged.has(ts) && recent.remove(channel, ts)) {
            frames.push({ type: "message", subtype: "message_deleted", channel, deleted_ts: ts, hidden: true });
          }
        }
      }
      return frames;
    }),
  );
  const at = (f: RawWsFrame) => String(f.event_ts ?? f.deleted_ts);
  return perBatch.flat().sort((a, b) => compareTs(at(a), at(b)));
}
