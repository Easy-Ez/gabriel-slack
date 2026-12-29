# Changelog

All notable changes to `gabriel-slack` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/) (pre-1.0: minor versions may break).

## [Unreleased]

## [0.17.0] - 2026-12-29

### Added
- Messages carry `reactions: MessageReaction[]` (`{ emoji, count, users }`, spec §10.2), empty when there are
  none: `HistoryMessage` (`channels.getHistory` / `iterateHistory` / `getMessages`, activity entries) and
  `ThreadMessage` (`threads.getContext` / `iterateReplies`), also on scoped clients. `users` have resolved
  names and can be fewer than `count` when Slack truncates the list. No extra `reactions.get` request.
- `threads.getContext({ latest })` reads only replies older than a timestamp (itself excluded), and
  `ThreadContext.hasMore` tells whether there are replies older than the returned ones.

### Changed
- `threads.getContext({ limit })` counts replies only; the root message comes on top.

### Fixed
- `threads.getContext()` with a `limit` above 200 returned messages out of order, repeated the root
  message and did not end with the newest reply. It now returns the root once, then the newest `limit`
  replies from oldest to newest; `formattedTranscript` follows the same order.
- `threads.getContext()` always includes the root, also when `threadTs` is a reply and Slack returns only
  that reply.
- `threads.iterateReplies()` repeated the root message on every page; it now yields it once. The order is
  unchanged and now documented: newer pages first, oldest to newest within a page.

## [0.16.0] - 2026-12-24

### Added
- Edits and deletions made while disconnected (spec §10.4). A cold reconnect, a restart with a persistent
  state store and an overflow recovery read the last `recovery.recentMessagesLimit` delivered messages again
  (default 200, at most 1000, `0` turns it off) and deliver what changed as `message.updated` /
  `message.deleted` with `delivery: "backfill"`, without the previous content. `connection.gap.updatesRecovered`
  counts them. Unchanged messages cost only their timestamp. The state store keeps channel, timestamps
  and versions, never content.
- `isEphemeral: true` on `message.created` / `message.updated` marks messages only the signed-in user can
  see (spec §6.6). `toLLMContext()` says so too.

### Changed
- Web API, EdgeAPI and WebSocket requests now have the query, form fields, order and headers of the
  current Slack web client (spec §4, §5.1), with Chrome 158 as the User-Agent. `_x_num_retries` counts
  the attempts, and `gabriel-*` values are no longer sent as `_x_reason`. New metadata fields
  `buildId`, `secChUa`, `secChUaPlatform`: they are dropped when only the
  `agentVersion` / `userAgent` they belong to is overridden.
- `ctx.reply()`, `ctx.replyStream()` and `ctx.react()` on an ephemeral message fail with `INVALID_STATE`
  instead of writing to a thread nobody else can see.

### Fixed
- Ephemeral messages no longer move the recovery watermark: they are not in the channel history.

## [0.15.0] - 2026-12-22

### Added
- `client.usergroups.list()` (also on scoped clients from `client.scope()`; spec §7.3) returns every
  active user group of the workspace as `UsergroupRef` `{ id, handle, name?, isMember? }`. Use it to
  find a group's ID by its handle and mention the group with `<!subteam^ID>`; a plain `@handle` is
  only text and notifies nobody. Once the list was read (by the start-up preload or the first call),
  calls are answered from memory and `subteam_*` events keep it current. When the list cannot be read
  the call fails with the error, never with an empty list, and the next call tries again.

## [0.14.0] - 2026-12-18

### Added
- `recovery.maxConcurrentReads` (default 3, integers 1–16; spec §10): every read of a blocking or
  reconciling recovery — channel history, watched threads, extra threads — now shares one pool of
  this many requests in flight, instead of reading channels and watched threads one at a time and
  extra threads 3 at a time. Pages of one channel or thread are still read in order. Delivery order,
  de-duplication and `connection.gap` (`channelsRecovered`, `threadsRecovered`, `unrecovered`,
  `truncated`) are the same as before whatever the value. Raise it when a cold start with many
  channels or threads takes long; higher values reach Slack's rate limits sooner (they are waited
  out and retried).
- `recovery.watchedThreadsMaxAgeMs` (default: none; spec §10.1): threads you posted in or
  subscribed to leave the recovery list once they have had no activity (a write or subscription
  through this client, or a reply received) for that long, and their stored watermark is deleted.
  Without it the list keeps growing to `watchedThreadsLimit` (100) and every thread on it is read on
  each cold start. The stored list now records each thread's last activity; lists stored by earlier
  versions are read as active from the moment they are loaded.

### Changed
- Before reading watched and extra threads, recovery reads their roots with `messages.list` (one call
  per 50 threads) and skips the threads whose `latest_reply` is not newer than the watermark (spec
  §10). Threads without that information, or all threads if the call fails, are read as before.
  The set of recovered messages does not change; a cold start whose threads had no new replies sends
  far fewer `conversations.replies` requests.

### Fixed
- When several requests to one Web API method are rate limited at the same time, the shared
  cool-down now ends with the latest `Retry-After` instead of the last one received, and requests
  waiting for it check again when they wake (spec §4), so they no longer spend retries by resuming
  early.

## [0.13.1] - 2026-12-17

### Fixed
- Recovery no longer reports a thread that was deleted as a whole (root and every reply) as a failure
  (spec §10). Slack answers `thread_not_found` for it; there is nothing to recover, so a watched
  thread or one from `recovery.extraThreads` is left out of `connection.gap.unrecovered`, and
  `connection.ready` is no longer `degraded` because of it. Replies read before the error are still
  delivered. Other errors are reported as before, and `threads.getContext()` and `threads.watch()`
  behave as before.

## [0.13.0] - 2026-12-16

### Added
- `LinkPreview.forwarded` (spec §6.5): set when the sender forwarded a Slack message
  (`is_msg_unfurl` and `is_share`), with `author` (`id`, `displayName`), `channelId`, `ts` and
  `files` of the original message; `text` is then what its author wrote. The author's name is looked
  up like a sender's. Given wherever `linkPreviews` are: `message.created`, `message.updated`,
  history, threads, activity and search. Type `ForwardedMessage` is exported.

### Changed
- `toLLMContext()` lists forwarded messages in a `<forwarded_messages>` section with their author and
  files, instead of among the `<link_previews>` labelled as generated automatically. If your system
  prompt names the untrusted sections, add this one.
- `threads.getContext().formattedTranscript` shows the full text and the file names of forwarded
  messages under `[forwarded message from <author> <url>]:`, and no longer writes `_(empty)_` for a
  message that only forwards another. Other link previews are unchanged.

## [0.12.0] - 2026-12-09

### Added
- User details (spec §7.2), all read-only:
  - `users.getInfo(id | ids)` returns `UserInfo` from the cached `users/info` record: `realName`,
    `firstName`, `lastName`, `email`, `title`, `phone`, `timezone`, `avatarUrl`, `teamId`, `status`
    and `isAppUser`, `isAdmin`, `isOwner`, `isGuest`, `isDeactivated` (the account was deactivated).
  - `users.getProfile(id)` loads custom profile fields on demand (`users.profile.get`, labelled with
    the workspace definitions from `team.profile.get`): `fields`, plus `team`, `department` and
    `managerField` picked by label. Cached five minutes.
  - `users.getManager(id)` resolves the manager field lazily to a `UserInfo`: a user ID or mention is
    used directly; an email is looked up with a people search and accepted only on an exact match.

## [0.11.0] - 2026-12-07

### Added
- `recovery.extraThreads({ cause })`: threads to read once during a blocking recovery
  (`cold_resync` / `overflow`), for replies in old threads the client never took part in, which
  recovery cannot see otherwise. Returns `{ channel, threadTs, after }[]` (or a promise of it);
  not called on fast reconnects; without it recovery is unchanged.
  - Each thread is read with `conversations.replies(oldest = after)` (bounded pages, at most 3
    threads at a time) and its replies join the backfill: one name lookup, `delivery: "backfill"`,
    timestamp order with channel history, the same de-duplication, before `connection.ready`.
  - One-shot and read-only: the threads are not watched, move no watermark and nothing about them is
    persisted; no subscription, no mark.
  - Threads already watched are skipped, invalid entries dropped, more than
    `recovery.maxExtraThreads` (default 200) cut off with `connection.gap.truncated = true`. A callback
    that throws or takes longer than `recovery.extraThreadsTimeoutMs` (default 5000) is logged at
    `warn` and treated as an empty list.
  - `connection.gap` lists them in `threadsRecovered` / `unrecovered` (`fromTs` = `after`) and counts
    their replies in `recoveredCount`; a gap that is only truncated is now reported too.
  - Types `ExtraThread`, `ExtraThreadsContext` are exported.

## [0.10.1] - 2026-12-02

### Changed
- Device-bound session renewal follows the standard DBSC flow: the SDK asks `RefreshSession`
  for a challenge (403 + `Secure-Session-Challenge`) and signs it, instead of first sending
  `auth.test` without the bound cookie. That request remains the fallback when the refresh
  endpoint gives no challenge. A proof over a stale challenge is retried once with the fresh one.

## [0.10.0] - 2026-12-01

### Added
- `files.uploadMany({ files, channel?, threadTs?, markdown?, attribution?, messageTimeoutMs? })`: up to
  10 files (`MAX_FILES_PER_MESSAGE`) shared in **one** message, with optional Markdown shown above
  them, as the Slack client sends a draft with attachments. `markdown` keeps its formatting (a
  `markdown` block) and gets the attribution line like `chat.send`; text longer than one message
  fails with `MSG_TOO_LONG` before anything is uploaded. Every file is uploaded before the message
  is shared, so a failed file shares nothing and the error names it (`file 2 of 3 (b.png): …`).
  Resolves `{ files, channel?, ts? }`, where `ts` is the share message (from the response or this
  client's echo, waited for up to `messageTimeoutMs`, default 5000) and works with `chat.update` /
  `chat.delete`. Scoped views apply the disclosure suffix and refuse attribution overrides.
  `files.upload` still sends its intro as plain text, without attribution.
  - The approval hook of a scoped view gets action `files.upload` with
    `{ filenames, channel, threadTs, markdown }` (no `filename`: a hook that checks file names should
    read `filenames`).
  - A share into a thread adds the thread to the recovery activity list, as `chat.send` does.
  - Shares are not queued behind `chat.send` posts to the same channel: await a send before sharing
    when the order matters.
- Device-bound sessions (Slack's Device Bound Session Credentials, used for new web sign-ins since
  2026-11-16). A bound session needs a short-lived `dbd` cookie (about 25–30 min) next to `d`.
  - `signInWithBrowser()` / `gabriel auth login` keep the browser from binding the session with its
    own key; when Slack asks, the SDK registers a key it holds and returns `deviceBoundSession`
    (saved in `auth.json`; pass it as `auth.deviceBoundSession` — `loadSessionCookie()` and
    `GabrielClient.fromCookie()` do this). `result.deviceBinding` reports `bound`, `not_requested`,
    `declined` or `failed`; `deviceBinding: false` / `--no-device-binding` leave the session unbound.
  - The SDK renews `dbd` 3 minutes before it expires, before opening a WebSocket, and after Slack
    rejects it (HTTP 403, or the gateway's `service not available` before `hello`), then replays the
    request once. Renewals emit `auth.refreshed` with `trigger: "device_bound_session"`.
  - A binding the SDK cannot renew ends in `auth.dead` with `device_bound_elsewhere` (bound by a
    browser), `device_bound_session_expired` (imported `dbd` expired) or
    `device_bound_refresh_rejected`.
  - `gabriel auth extract` and `parse-curl` also import `dbd` (works until it expires).
- `signInWithBrowser({ browserArgs })` and `GABRIEL_CHROME_ARGS` add launch flags to the sign-in
  window, e.g. `--proxy-server=…`.

### Changed
- Scoped `files.upload`: the approval hook's params also carry `threadTs` and `introMarkdown`.
- `files.upload` into a thread adds the thread to the recovery activity list (spec §10.1 already
  said "threads this client wrote in").
- `FilesApi`'s third constructor argument is now a hooks object; a bare function is still accepted
  and taken as the client_msg_id callback it was before.
- Ordinary (unbound) sessions are unchanged. `gabriel auth status` now also makes one Web API call,
  since the cookie exchange does not check the device binding, and shows the binding.

## [0.9.1] - 2026-11-30

### Changed
- A Web API / EdgeAPI response whose body is not a JSON object (an HTML page, an empty body, a
  redirect) is retried like a 5xx where retries are allowed. Once retries are exhausted the
  `SERVER_ERROR` states what came back instead — media type, where a redirect pointed (path only)
  and body size, e.g. `conversations.open: HTTP 200 with a non-JSON body (text/html, redirected to
  /signin, 5120 bytes)` — and carries `attempts`. A JSON `null` or array no longer crashes the
  call.
- A body that breaks off while it is read (reset, per-request timeout) is a retryable
  `NETWORK_TIMEOUT` instead of a non-JSON `SERVER_ERROR`.
- `conversations.open` is retried on timeouts and 5xx: it opens the conversation or returns the
  one that already exists.

## [0.9.0] - 2026-11-27

### Changed
- `chat.itemDeadlineMs` defaults to **75000** (was 30000). The deadline covers the wait for a send
  slot and every HTTP attempt; 30s only fit two of the four 15s attempts.
- A post that misses its deadline while still waiting for a send slot now fails with
  `NETWORK_TIMEOUT` instead of `CANCELLED`.

### Added
- `GabrielError.attempts`: transport errors raised after HTTP retries, and posts that miss
  `itemDeadlineMs`, list each failed attempt as `{ outcome, durationMs, detail? }` (`timeout`,
  `network` with the transport code such as `ECONNRESET`, `server_error`, `rate_limited`,
  `slack_error`, `aborted`). The error message summarizes them together with the time spent
  waiting for a send slot, e.g. `chat.postMessage exceeded itemDeadlineMs (75000ms): waited 0.0s
  for a send slot; 2 attempts: #1 network ECONNRESET after 0.3s; #2 timeout after 15.0s`.
  `RequestOpts.attempts` collects them for callers of `core.callWebApi`.

## [0.8.0] - 2026-11-17

### Added
- `threads.watch({ channel, threadTs, after? })`: watch a thread **locally only**. Unlike
  `threads.subscribe()` it sends no write request (no `subscriptions.*`, no mark, no message), so
  the user's Threads view and notifications stay untouched. The thread joins the recovery list,
  persisted in the state store, so its replies are fetched after reconnects and restarts. Replies
  after `after` (default: the root; the watermark only ever moves forward) are fetched right away
  and delivered as `message.created` with `delivery: "backfill"`, de-duplicated against realtime
  events; the call resolves with `{ recovered, complete }` once their handlers finished. Fetch
  failures resolve with `complete: false` instead of throwing.
- `threads.unwatch({ channel, threadTs })` and `threads.watched()` (watched threads and their
  watermarks).
- When `message.thread_meta_updated` announces a reply of a watched thread that does not arrive in
  realtime within `recovery.threadReplyGraceMs` (default 2000), the thread is fetched from its
  watermark. Covers Slack not pushing replies of threads the user is not subscribed to.
- `recovery.maxExplicitThreadWatches` (default 500): bound of the local watch list, separate from
  `watchedThreadsLimit`; exceeding it throws `SUBSCRIPTION_CAP_EXCEEDED`. Watched threads are never
  evicted by the activity LRU.

### Changed
- Thread replies fetched directly from a thread (`threads.watch()` and its fallback) move only
  that thread's watermark, never a channel's.
- `threads.subscribe()` / `unsubscribe()` are documented as writing Slack's subscription state.
  Unsubscribing no longer drops the recovery watermark of a thread that is also watched with
  `threads.watch()`.

## [0.7.0] - 2026-11-13

### Changed
- **Behavior change: `markdown` no longer contains link previews.** Slack's unfurls (attachments
  with `original_url`, `from_url`, `is_app_unfurl` or `is_msg_unfurl`, e.g. a GitHub pull request
  or a shared Slack message) used to be appended to `message.created.markdown`,
  `message.updated.currentMarkdown` / `previousMarkdown`, `ai.stream_*.markdown` and the
  `markdown` of thread, history, activity and search messages, so a message that was only a link
  could turn into thousands of characters the sender never wrote. They are now left out and given
  separately (see below). Legacy attachments without these markers (e.g. posted by bots) are still
  rendered into `markdown`. Code that searched `markdown` for preview text should read the new
  fields instead.
- `toLLMContext()` lists link previews after the body in a `<link_previews>` section, inside the
  untrusted envelope and labelled as generated automatically, not written by the sender. Thread
  transcripts (`formattedTranscript`) show one `[link preview, auto-generated: …]` line per preview.

### Added
- `LinkPreview` (`{ url, serviceName?, title?, text? }`) and `message.created.linkPreviews`,
  `message.updated.currentLinkPreviews`, and `linkPreviews` on `ThreadMessage`, `HistoryMessage`
  (also activity entries' messages) and `SearchMessageHit`; empty arrays when there is none. A
  `message_changed` that only adds a preview still emits `message.updated`, with the preview in
  `currentLinkPreviews`. Names mentioned inside attachments are now looked up for rendering.

## [0.6.0] - 2026-11-12

### Added
- `user.profile_changed`: a user's display name, real name or handle changed (`changed`,
  `previous`). The user cache is updated first, so `users.resolve()` returns the new values.
  Status- or avatar-only changes do not trigger it.
- `presence.watchProfiles(userIds)`: subscribe to profile changes only (no presence, no DND).
  Slack pushes profile changes only for subscribed users; up to 900 per connection.

### Changed
- `presence.watch(…, { trackProfileAndDnd: true })` and `watchProfiles` share the 900-user profile
  pool; DND subscriptions are only sent for `trackProfileAndDnd` watchers.
- `user.status_changed` keeps working after the user cache entry expires (the last record of each
  subscribed user is kept while it is subscribed).

## [0.5.0] - 2026-11-12

### Added
- `hydration.backfillBudgetMs` (default 5000): how long a gap recovery waits for the names of all
  its messages before dispatching them. `0` skips the shared lookup.

### Changed
- `hydration.hydrateBudgetMs` defaults to 1000 (was 300). One name lookup round trip commonly takes
  250–450 ms, so the old budget ran out on most cache misses.

### Fixed
- Backfilled events no longer arrive without sender, channel and mention names after a restart:
  gap recovery resolves the names of the whole batch before dispatching it.
- An event whose name lookup outlasted its budget is rendered again with the names known by then
  when it leaves its lane and when each handler starts, instead of keeping raw IDs.

## [0.4.1] - 2026-11-10

### Fixed
- `client.activity.list` / `iterate` and `client.channels.getMessages` no longer fail with
  `too_many_channels` when one page points at more than 20 conversations: messages are fetched
  in calls of at most 20 channels.

## [0.4.0] - 2026-11-10

### Added
- `client.channels.listDirect()` / `iterateDirect({ activeSince })`: your 1:1 and group direct
  conversations with the timestamp of their newest message, including closed ones.
- `client.activity.list({ types })` / `iterate({ types, since })`: the Activity feed (mentions,
  DMs, thread replies, reactions). Each entry is resolved to its full message; use
  `types: ["at_user"]` for messages that name you.
- `client.channels.getMessages({ channel, timestamps })`: fetches specific messages, thread
  replies included.
- `HistoryMessage` has `mentions`, `mentionReasons`, `subtype` and `isDeleted`; `ThreadMessage`
  has `mentions` and `mentionReasons`; `SearchMessageHit` has `mentions`, `mentionReasons`,
  `files`, `attribution` and `channel.isIm` / `channel.isMpim`.
- Scoped views expose the new reads, limited by `read.channels`; `channels.getHistory` accepts
  `inclusive` there too.
- Types `ActivityItem`, `ActivityType`, `DirectConversation`.

None of the new reads marks anything read.

## [0.3.0] - 2026-11-04

### Added
- `message.created` has `mentionReasons`: why the message mentions you, as `"direct"` (you, by ID),
  `"usergroup"` (a user group you belong to) and / or `"broadcast"` (`@here` / `@channel` /
  `@everyone`), each at most once in that order; empty when it does not. `isMentioningMe` is
  unchanged and equals `mentionReasons.length > 0`. To react only when you are named, use
  `mentionReasons.includes("direct")`.
- User group entries in `mentions` have `includesMe: true | false` when the SDK knows whether you
  belong to the group (user group preload or membership events), and leave it out otherwise.
- `MentionReason` type.

## [0.2.0] - 2026-11-03

### Added
- `signInWithBrowser()`: signs in through a dedicated Chrome / Chromium window with a temporary
  profile and returns the session cookie plus the signed-in workspaces, for apps that store the
  cookie themselves (e.g. in the OS keychain). Prints nothing, reports progress through `onStatus`,
  supports `signal` / `timeoutMs` / `browserPath`, and always deletes the temporary profile.
- `listWorkspaces()`: verifies a session cookie and lists its workspaces without exposing tokens.
- Error codes `BROWSER_NOT_FOUND` and `SIGN_IN_TIMEOUT`.
- Opt-in agent attribution line, a tagged context block above the message body such as
  `:robot_face: Paimon (Assistant) · confirmed by @Me`. It shows readers that an agent wrote a message
  that would otherwise look like the account owner's own. Off by default; existing calls behave
  exactly as before.
- `GabrielClientOptions.attribution` sets the client default, either as preset fields
  (`{ icon, name, role, review }`) or as custom mrkdwn `{ text }`, which can be a string with a
  `{self}` placeholder or a function. `SendOptions`, `ReplyOptions`, `CreateStreamOptions` and
  `replyStream()` take a per-write `attribution` override; pass `false` to leave the line off.
- `review` can be `"unconfirmed"` (the default), `"confirmed"` or `"hidden"`. `"confirmed"` is
  accepted only per write, never as the client default.
- The line is carried on every chunk, every `chat.update` edit and every stream placeholder, refresh
  and continuation, and chunk budgets leave room for it.
- `chat.previewAttribution()` and the pure `renderAttribution()` return the exact line without
  sending it. `parseAttribution()`, `ATTRIBUTION_BLOCK_ID`, `DEFAULT_ATTRIBUTION_ICON` and the
  `Attribution*` / `RenderedAttribution` / `MessageAttribution` types are exported too.
- Received messages expose a self-declared line as `attribution: { text, review? }` on
  `message.created`, `message.updated`, thread messages and `HistoryMessage`, and remove it from
  `markdown`. `toLLMContext()` and thread transcripts label it as self-declared and unverified.

### Changed
- `gabriel auth login` is built on `signInWithBrowser()`. It now finds the DevTools port through
  Chrome's `DevToolsActivePort` file instead of guessing a free port, notices a closed sign-in window
  on macOS, and fails with `BROWSER_NOT_FOUND`, `SIGN_IN_TIMEOUT` or `AUTH_DEAD` instead of
  `INVALID_ARGUMENT` / `INVALID_STATE` / `NETWORK_TIMEOUT`.

### Security
- Attribution text that contains broadcast mentions (`@here`, `@channel`, `@everyone`) or user-group
  mentions is rejected, and preset fields are escaped. Scoped views reject per-write attribution
  overrides, so an LLM tool can't claim `"confirmed"` or drop the line.

## [0.1.1] - 2026-10-30

### Changed
- First release published from GitHub Actions through npm trusted publishing (OIDC) with provenance;
  no long-lived npm token is involved. The package contents are unchanged from 0.1.0.

## [0.1.0] - 2026-10-30

### Added
- `GabrielCore`: cookie → token exchange with singleflight refresh and terminal `AUTH_DEAD`;
  Web API / EdgeAPI transport with timeouts, per-method 429 cool-downs and idempotency-aware
  retries; WebSocket state machine (epochs, 10 s ping, 25 s dead-peer, 285 s fast-reconnect
  tickets, `goodbye`, full-jitter backoff); raw frame subscriptions and protocol-drift reports.
- `GabrielClient`: typed events (one primary event per frame), hydration with a time budget,
  per-channel ordered dispatch, bounded keyed executor, handler timeouts, middleware,
  `waitForReply`, pull-mode `events()`.
- Chat: Markdown chunking with fence healing, per-channel FIFO, priority send semaphore,
  `client_msg_id` idempotency, `preserveUnreadCursor`, latest-wins streaming controller.
- Threads, files (3-step upload, guarded downloads), search, reactions, users, channels APIs.
- Presence and profile/DND subscription pools with gateway limits and reconnect replay.
- Origin detection, loop breaker, `scope()` sandbox, `toLLMContext()`.
- Gap recovery with watermarks; `MemoryStateStore`, `FileStateStore`.
- `gabriel` CLI: `auth login` (dedicated Chrome sign-in window), `auth extract` (read from a Chrome debug port), `auth parse-curl`, `auth status`, `auth logout`.
- `examples/smoke-readonly.ts` (zero-write) and `examples/smoke-write.ts` (writes to one channel, then cleans up) live smoke tests.

### Fixed
- File share messages created by `files.upload` are now recognized as this client's own echo.
