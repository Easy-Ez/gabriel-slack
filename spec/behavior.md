# Gabriel SDK Behavior Specification

Status: **v0.1 (draft)** — normative for all Gabriel SDKs. "MUST", "SHOULD" and "MAY"
follow RFC 2119. Numbers in this document were measured against the Slack Web client
protocol; SDKs MUST use them as defaults and MAY expose them as options.

## 1. Scope

Gabriel speaks the protocol of the Slack **web client**: a workspace session token
(`xoxc-…`) paired with the `d` session cookie (`xoxd-…`). It does not use OAuth apps,
bot tokens or Events API webhooks. Because a session acts as the signed-in person, every
SDK MUST treat credentials as secrets and MUST make loop protection and least-privilege
sandboxing available by default (§8, §9).

## 2. Layers

| Layer | Name | Responsibility |
| :--- | :--- | :--- |
| Low | `GabrielCore` | Credentials, HTTP / EdgeAPI / WebSocket transport, connection state machine, raw frames. No business assumptions; frames are delivered unmodified. |
| High | `GabrielClient` | Typed events, entity hydration, ordering, loop guard, subscriptions, sending, recovery, sandbox. Built only on the low layer, which stays reachable as `client.core`. |

## 3. Credentials

1. The `d` cookie is the only required credential. The SDK MUST derive the workspace
   token, team ID, domain and user ID with `GET https://app.slack.com/auth?app=client&response_type=json`
   sending only `Cookie: d=…` and a current browser `User-Agent`. A device-bound session
   (§3.1) additionally needs its bound cookie on every Web API, EdgeAPI and WebSocket request;
   the exchange itself does not check it.
2. When the session spans several workspaces the caller selects one (`workspace` =
   domain or team ID). An optional `allowedTeams` list MUST be enforced before connecting.
3. Auth state machine: `VALID → REFRESHING → VALID | AUTH_DEAD`.
   * `invalid_auth`, `not_authed`, `token_expired`, `token_revoked` trigger a refresh.
   * Concurrent failures MUST collapse into **one** exchange (singleflight); the failed
     request is replayed once with the new token.
   * An exchange that redirects, returns 401/403, non-JSON, or no longer lists the team
     means the cookie is dead: enter terminal `AUTH_DEAD`, stop reconnecting and retrying,
     and emit `auth.dead`.
   * Successful refreshes emit `auth.refreshed { teamId, trigger, refreshedAt }`.
4. Events, logs and errors MUST NOT contain token, cookie or reconnect-ticket values.
   Redacted form: prefix + `...[REDACTED, len=N]`.
5. SDKs MUST NOT offer a hook that hands refreshed tokens to application code.

### 3.1 Device-bound sessions (DBSC)

Since 2026-11-16 Slack binds new web sessions to the signing device with Device Bound Session
Credentials (W3C draft). Binding is opt-in by the client: a session whose registration is not
answered, or fails, stays an ordinary session that works with `d` alone. SDKs MUST support both.

1. **Registration.** The signed-in response carries
   `Secure-Session-Registration: (ES256 RS256); path="https%3A%2F%2Fslack.com%2Fdbsc%2FStartSession"; challenge="…"`
   (the path may be URL-encoded). To bind, the client generates a P-256 key and sends
   `POST {path}` with the session cookies, `Origin` of that URL and
   `Secure-Session-Response: <JWT>` — header `{"alg":"ES256","typ":"dbsc+jwt","jwk":{public key}}`,
   payload `{"jti": challenge}` (plus `authorization` when the registration carried one). Slack
   answers `200` with `{"session_identifier","refresh_url":"/dbsc/RefreshSession","scope",
   "credentials":[{"type":"cookie","name":"dbd",…}]}` and sets the bound cookie `dbd`
   (Domain `.slack.com`, HttpOnly, about 25–30 min). Any other answer (observed: `400`) leaves the
   session unbound.
2. **Browser sign-in.** A sign-in helper that drives a browser MUST keep the browser from binding
   the session with its own key (which the SDK could never use) and MAY register a key it holds
   itself. Registration MUST only be sent to https Slack hosts.
3. **Requests.** A bound session sends `Cookie: d=…; dbd=…` (the bound cookies that have not
   expired). Without a valid `dbd`:
   * Web API / EdgeAPI answer **403** with an empty `text/html` body. When `dbd` is absent the
     response carries `Secure-Session-Challenge: "<challenge>";id="<session_identifier>"`; with an
     expired or replaced `dbd` it carries no challenge.
   * The WebSocket handshake succeeds, then the gateway sends
     `{"type":"error","error":{"msg":"service not available","code":500}}` instead of `hello`.
4. **Refresh** (standard DBSC). `POST {refresh_url}` (resolved against the registration URL) with
   `Sec-Secure-Session-Id: <session_identifier>` and the cookies, without a proof; the endpoint
   answers `403` with `Secure-Session-Challenge`. Sign it (`Secure-Session-Response: <JWT>` as
   above, without `jwk`) and send the request again. A challenge Slack already attached to a
   rejected request (item 3) MAY be signed directly. If the signed request is answered `403` with
   a new challenge (the signed one was stale), sign that once more. `200` sets a new `dbd`; its
   lifetime is not reset to a fixed value, so renewals MUST be timed from the cookie's own
   `Max-Age` / `Expires`.
   * Fallback: if the refresh endpoint answers the unsigned request without a challenge (one probe
     observed `400`), take the challenge from a request sent without `dbd` (the SDK uses
     `auth.test`); if that request succeeds, the session is no longer bound.
5. **SDK behavior.**
   * Renew the bound cookie before it expires (reference: 3 min ahead) and before opening a
     WebSocket when it is about to expire.
   * A 403 on a bound session, or any 403 carrying `Secure-Session-Challenge`, triggers one
     renewal (singleflight, as for token refreshes in §3) and one replay. A WebSocket `service not available` before
     `hello` triggers a check with `auth.test`: a 403 means the binding is the cause.
   * Successful renewals emit `auth.refreshed` with `trigger: "device_bound_session"`.
   * Enter `AUTH_DEAD` (reasons in `auth.dead`): `device_bound_elsewhere` — Slack demands a bound
     cookie for a session the SDK holds no binding for (bound by a browser);
     `device_bound_session_expired` — a binding imported from a browser (cookies, no key) expired;
     `device_bound_refresh_rejected` — the refresh endpoint refused (4xx). A 5xx or network failure
     is transient: the state stays `VALID` and the next request retries.
   * The signing key, `dbd` and `session_identifier` are secrets (§3, item 4).

## 4. HTTP

* Web API: `POST https://{domain}.slack.com/api/{method}`, `multipart/form-data`, fields in this
  order: `token`, the method's own, `_x_reason`, `_x_mode=online`, `_x_app_name=client`,
  `_x_sonic=true`; objects are JSON-encoded. Default timeout **15 s**. `_x_reason` is a value the web
  client uses for the same purpose; when there is none it is omitted, never invented.
* Web API query, in this order: `_x_id` (`{buildId}-{seconds with 3 decimals}`), `_x_gantry=true`,
  `_x_desktop_ia=4`, `_x_ia_version=ia4`, `slack_route={teamId}`, `_x_version_ts={agentVersion}`,
  `_x_background=true` (the client has no focused window), `_x_frontend_build_type=current`,
  `_x_num_retries` (0 for the first attempt).
* EdgeAPI: `POST https://edgeapi.slack.com/cache/{teamId}/{endpoint}?_x_app_name=client&_x_num_retries=…`,
  JSON body including `token`, sent as `Content-Type: text/plain;charset=UTF-8`. Default timeout
  **10 s**. Batch lookups carry at most **100** IDs.
* Headers of both: `Accept: */*`, `Accept-Language`, `Cookie`, `Origin`, `Priority: u=1, i`,
  `Sec-Ch-Ua`, `Sec-Ch-Ua-Mobile`, `Sec-Ch-Ua-Platform`, `Sec-Fetch-Dest: empty`,
  `Sec-Fetch-Mode: cors`, `Sec-Fetch-Site: same-site`, `User-Agent`.
* `userAgent` and the `Sec-Ch-Ua*` values describe one browser, `agentVersion` and `buildId` one web
  client build. An override of `userAgent` alone drops the `Sec-Ch-Ua*` headers; an override of
  `agentVersion` alone makes the `_x_id` prefix `noversion`.
* The SDK MUST NOT send values that describe a real device or window it does not have: the web
  client's browser fingerprint (`fp`) and window state checks (`_x_fg_*`) are left out.
* HTTP 429: honor `Retry-After`; the cool-down is shared by every caller of the same method.
  Concurrent 429s of one method keep the latest end; a request waiting for the cool-down checks
  again when it wakes, so requests already in flight and requests still queued resume together
  and each spends its own retries only on its own answers.
* Retries for timeouts / 5xx are allowed only for read-only methods, `chat.postMessage`
  with a `client_msg_id`, and overwrite-style or naturally idempotent writes (`chat.update`,
  `reactions.*`, `conversations.mark`, `subscriptions.thread.*`, `conversations.open`). Other
  writes MUST NOT be retried.
* A response whose body is not a JSON object (an HTML page, an empty body, a redirect) is a
  transient server failure: it is retried under the same rules as a 5xx and, once retries are
  exhausted, fails with `SERVER_ERROR`. The error states the HTTP status, the media type, the
  path a redirect pointed to (path only — no query, and only whether the host changed) and the
  body size; never the body itself.
* Multipart encoding normalizes line breaks to CRLF; length budgets count `\n` as 2.
* Session credentials MUST only be sent to `https` Slack hosts.
* HTTP 403 on a device-bound session: §3.1.

## 5. WebSocket

### 5.1 Handshake

`wss://wss-primary.slack.com/?token=…&sync_desync=1&slack_client=desktop&start_args=…&no_query_on_subscribe=1&flannel=3&lazy_channels=1&gateway_server={teamId}-1&batch_presence_aware=1`
with headers `Cookie: d=…` (plus the bound cookie of a device-bound session, §3.1),
`Origin: https://app.slack.com`, `User-Agent: <browser>`, `Accept-Encoding`, `Accept-Language`,
`Cache-Control: no-cache` and `Pragma: no-cache`; no `Sec-Ch-Ua*` or `Sec-Fetch-*` headers.

### 5.2 State machine

```
DISCONNECTED → CONNECTING_FAST | CONNECTING_COLD → AWAITING_HELLO → RESYNCING → READY | READY_DEGRADED
any → BACKOFF → DISCONNECTED            any → CREDENTIAL_REFRESH → DISCONNECTED | AUTH_DEAD
```

* Each socket gets a new **connection epoch**; callbacks from older epochs are ignored.
* `hello` MUST arrive within **10 s** of open.
* Send `{"type":"ping","id":n}` every **10 s**. If no frame of any kind arrives for
  **25 s**, the peer is dead: close and reconnect.
* Upstream `id`s start at **16385** and increase monotonically; `ping` shares the counter.
  Commands awaiting `reply_to` time out after **10 s**; closing the socket MUST reject all
  pending commands immediately (`SOCKET_CLOSED`).
* `reconnect_url` frames carry a fast-reconnect ticket valid for **285 s** after receipt,
  and only for the token it was issued with. A fast attempt that fails before `hello`
  discards the ticket (the next attempt is cold).
* `goodbye`: close with code **4104** and reconnect immediately.
* Error frames: `Socket URL has expired` / `Subscription failure from the CS` discard the
  ticket; `invalid_auth` triggers a credential refresh; `rate_limited`, `ratelimited`,
  `backend_overloaded`, `unknown` delay the next attempt by `retry_after` (default 30 s);
  `service not available` before `hello` is checked against the device binding (§3.1) and
  otherwise treated as an outage (backoff).
* The clock behind the dead-peer check and the ticket lifetime MUST keep running while the computer
  sleeps, so that both have expired after a long sleep instead of continuing where they stopped.
* Backoff: full jitter, base **1 s**, cap **60 s**, reset after reaching READY.
* `hello.fast_reconnect === true` means the gateway replays frames missed while
  disconnected (measured up to 150 s). Cold connections replay nothing. **Neither keeps
  subscriptions**: all subscriptions MUST be replayed after every `hello`.

## 6. Events

### 6.1 One primary event per frame

| Raw frame | Event |
| :--- | :--- |
| `message` with no subtype, `file_share`, `thread_broadcast`, `bot_message`, `me_message` | `message.created` |
| `message_changed` with `streaming_state` (or `ai_context.result_status`) | `ai.stream_updated` / `ai.stream_completed` |
| `message_changed` otherwise, if the body hash (text + blocks + file IDs + attachments) changed | `message.updated` (metadata-only changes produce nothing; a change that only adds or updates link previews still produces one, §6.5) |
| `message_deleted` (target ts = `deleted_ts`) | `message.deleted` |
| `message_replied` | `message.thread_meta_updated` |
| any other `message` subtype | `message.other` |
| `presence_change`, `manual_presence_change` | `presence.changed` (after diffing, §7) |
| `user_change` / `user_invalidated` / `user_status_changed` → refresh profile (§7.1) | `user.profile_changed` (display name, real name or handle actually changed), then `user.status_changed` (status actually changed, profile-subscribed users only) |
| `dnd_updated*` / `dnd_invalidated` → `dnd.teamInfo` | `user.dnd_changed` (DND actually changed) |
| `subteam_updated` / `subteam_members_changed` | `user.subteam_updated` |
| `user_typing` | `interaction.typing` |
| `reaction_added` / `reaction_removed` | `interaction.reaction_*` (target thread root resolved) |
| `channel_joined`, `channel_left`, `im_created`, `*_rename`, `*_archive`, self `member_joined/left_channel` | `channel.lifecycle` |
| `channel_marked`, `im_marked`, `group_marked`, `mpim_marked` | `channel.marked` (SDK-caused echoes suppressed) |
| `activity` | `unread.activity` |
| `badge_counts_updated` | `unread.badge_counts` (identical snapshots suppressed) |

Unknown frame types and message subtypes MUST be reported once via `guard.protocol_drift`
and stay available as raw frames.

### 6.2 Keys

* `eventId` — created: `{channel}:{ts}:created`; edits / deletes / AI streams:
  `{channel}:{targetTs}:{kind}:{eventTs}`; reactions add `:{user}:{reaction}`.
  Two edits of one message never share an `eventId`. SDKs de-duplicate message and
  reaction events by `eventId` (LRU ≥ 10,000).
* `laneKey` — from raw fields only: `channel ?? item.channel ?? subteam.id ?? user ?? "__global__"`.
* `executorKey` — `channel` (default) or `{channel}:{thread_ts ?? ts}` in thread mode.

### 6.3 Pipeline and ordering

1. Hydration (names, mentions, Markdown) starts immediately when a frame arrives, with a
   **1000 ms** budget; on timeout the event is delivered with what resolved, and unresolved
   mentions keep their raw `<@U…>` form. An event that timed out is rendered again with the names
   known by then when it leaves its lane and when each handler starts.
2. **Dispatch order** per `laneKey` equals arrival order regardless of hydration timing.
3. Handlers run in a bounded executor: global concurrency **32**, per key **1**, queue
   **5000**, in-flight bound **10,000**. Excess events are dropped with `guard.overflow`
   and pin the recovery watermark so they are re-fetched later. The WebSocket reader
   never blocks.
4. Handler failures are isolated and reported to the error callback. Handler time limit
   **300 s**: then the handler's cancellation signal fires (`HANDLER_TIMEOUT`); after a
   **5 s** grace the slot is released and further writes through that context fail
   with `CANCELLED`.
5. A `message_deleted` frame cancels handlers triggered by that message **immediately**,
   bypassing all queues.
6. `waitForReply` matches after hydration and before the executor queue, first scanning
   queued and recently delivered (10 s) messages; a waiting handler releases its slots
   and resumes ahead of queued work.

### 6.4 Message rendering

`markdown` is produced from `blocks` when present (rich text sections, lists, quotes,
preformatted with language, headers, sections, context, tables), else from mrkdwn entities
(`<@U…>`, `<#C…|name>`, `<!here>`, `<!subteam^S…>`, `<url|label>`), plus legacy
attachments that are not link previews. Link previews are never part of `markdown` (§6.5).

`message.created.mentionReasons` lists why the message mentions the user, each reason at most
once and in this order:

| Reason | When |
| :--- | :--- |
| `direct` | a `user` mention whose ID is the signed-in user |
| `usergroup` | a `usergroup` mention of a group the user is known to belong to |
| `broadcast` | `@here`, `@channel` or `@everyone` |

It is empty when the message does not mention the user. Keyword highlights never count.
`isMentioningMe` is `mentionReasons.length > 0`, so it is also true for user groups and
broadcasts; consumers that only care about the user being named use
`mentionReasons.includes("direct")`.

A `usergroup` mention carries `includesMe` (`true` / `false`) when the client knows the user's
membership of that group (from the user group preload, `subteam_self_added` /
`subteam_self_removed`, or a `subteam_members_changed` that adds or removes the user). When the
membership is unknown, `includesMe` is absent and the group does not count as a `usergroup`
reason.

When the first block is an attribution block (§9.1), it is removed before rendering and
mention extraction, and exposed as `attribution: { text, review? }` on `message.created`,
`message.updated` (current content) and fetched thread / history messages. `text` is the
block rendered to Markdown; `review` is the block ID suffix when it is `confirmed`,
`unconfirmed` or `hidden`, and absent otherwise.

`unread.badge_counts.mentionCount` = sum of `at_user`, `at_user_group`, `at_channel`,
`at_everyone`, `keyword`, `unjoined_channel_mention`, `list_record_assigned`,
`list_user_mentioned`, `list_todo_notification`, `list_approval_request`,
`list_approval_reviewed`. Unknown activity keys are passed through.

### 6.5 Link previews

Slack puts what the sender wrote in `text` / `blocks` and the previews it generates for links
(unfurls) in `attachments`, often seconds later through a `message_changed`. Previews are given
apart from the body so that consumers can tell them from the sender's own words.

An attachment is a **link preview** when it has `original_url`, `from_url`, `is_app_unfurl` or
`is_msg_unfurl` (a shared Slack message). Other attachments (for example legacy attachments posted
by bots, which carry none of these) keep being rendered into `markdown` as before.

Each preview becomes `{ url, serviceName?, title?, text?, forwarded? }`, in attachment order:

| Field | Source |
| :--- | :--- |
| `url` | `original_url`, else `from_url`, else `app_unfurl_url`, else `title_link`; empty string when none is present |
| `serviceName` | `"Slack"` for a shared Slack message (`is_msg_unfurl`), else `service_name`; absent when missing (app unfurls such as GitHub's usually have none) |
| `title` | `title`, rendered like `markdown` (§6.4); absent when empty |
| `text` | the attachment `blocks` rendered like `markdown`, else `text` rendered the same way; absent when empty |
| `forwarded` | the forwarded message (below); present only when both `is_msg_unfurl` and `is_share` are `true` |

When the sender **forwards** a Slack message, the attachment carries `is_share` as well as
`is_msg_unfurl`, and the message's own `text` is empty or holds only what the sender added. Its
preview then has `forwarded: { author?, channelId?, ts?, files }`, and `text` is what the original
author wrote:

| Field | Source |
| :--- | :--- |
| `author.id` | `author_id`; absent when missing |
| `author.displayName` | the resolved name of `author_id` (the same name as `sender.displayName`), else `author_name`, else `author_subname`; absent when there is none |
| `channelId`, `ts` | `channel_id`, `ts`: where the forwarded message is; absent when missing |
| `files` | the attachment's `files`, in the form of `message.created.files`; always present, empty when there is none |

`author` is absent when it would have neither field. `is_share` alone decides: links in the body are
not compared, and an `is_msg_unfurl` attachment without it is an ordinary preview without
`forwarded`. A forwarded message with files and no text still yields its preview, without `text`.
Forwarded files are never part of the message's own `files`.

* `message.created.linkPreviews` and `message.updated.currentLinkPreviews` are always present
  (empty arrays when there is none); `markdown` / `currentMarkdown` / `previousMarkdown` never
  contain them.
* A `message_changed` whose only change is a new or updated preview still produces
  `message.updated`, with `currentMarkdown` equal to the previous body and the preview in
  `currentLinkPreviews`.
* History, thread, activity and search messages carry `linkPreviews` by the same rules (§10.2).
* `toLLMContext()` lists previews in their own section inside the untrusted envelope, marked as
  generated automatically and not written by the sender, and forwarded messages in another one (§11).
* The formatted transcript of a thread gives each ordinary preview one line without its text. A
  forwarded message follows the sender's own words as `[forwarded message from <author> <url>]:`
  (`[forwarded message <url>]:` without an author), then its full text and its file names, indented.

### 6.6 Ephemeral messages

A `message` frame with `is_ephemeral: true` is visible to the signed-in user only ("Only visible to
you"). Slack does not store it: it never appears in the history and cannot be read again.

* It is delivered as `message.created` with `isEphemeral: true` (`message.updated` when it is
  edited); the field is absent on every other message.
* It moves no watermark (§10), is not among the recent messages of §10.4, and its `ts` is not
  recorded as a thread root.
* Nobody else can see it, so nothing can be attached to it: `ctx.reply()`, `ctx.replyStream()` and
  `ctx.react()` in its handler fail with `INVALID_STATE`. `chat.send()` to the channel still works.
* The LLM context (`toLLMContext()`) says that only the user can see the message.

## 7. Subscriptions

| Pool | Frame | Semantics | Limit |
| :--- | :--- | :--- | :--- |
| Presence | `presence_sub { ids }` | **Full overwrite**, no `reply_to`; debounce 100 ms | Serialized frame ≤ **16,000 bytes** (gateway silently drops frames over 16,384 bytes, losing every subscription) |
| Profile + DND | `subscription_update` subtypes `user_change_(un)subscribe_request`, `dnd_invalidated_(un)subscribe_request` | Incremental, ACKed via `reply_to` | ≤ **100** IDs per frame, ≤ **900** IDs per connection; gateway code 12 = cap reached, 15 = retry after 10 s |

* Subscriptions are reference-counted handles; the last release unsubscribes.
* Exceeding a limit MUST fail synchronously with `SUBSCRIPTION_CAP_EXCEEDED`.
* The gateway pushes an initial snapshot for every newly subscribed user (active and away)
  per connection. SDKs emit `isInitialSnapshot: true` for the first value, synthesize a
  snapshot for users already known on the current connection, and after reconnects emit
  only users whose presence actually changed.

### 7.1 Profile changes

* The gateway pushes `user_change` / `user_invalidated` only for users subscribed with
  `user_change_subscribe_request` on the current connection (measured on the official web client:
  every invalidation received was for a subscribed user; most frames are `user_invalidated` with
  only `user.id`). `watchProfiles(ids)` subscribes users for profile changes only; `watch(ids,
  { trackProfileAndDnd: true })` subscribes profile and DND. Both share the 900-ID pool; DND
  subscriptions are sent only for `trackProfileAndDnd` watchers.
* A frame whose `user` object has `name` and `profile` is used as the new record; any other frame
  re-fetches the user (EdgeAPI `users/info`). The user cache is updated **before** any event is
  emitted, so later events and `users.resolve()` see the new values.
* Frames are processed for subscribed users and for users that already have a cached record; other
  users are ignored (no lookup, no event).
* `user.profile_changed` is emitted when `displayName`, `realName` or `handle` differs from the
  previous record (a field missing from the new record never counts). `changed` lists the fields in
  that order and `previous` holds their old values. No previous record → no event. The previous
  record of a subscribed user is kept for as long as it is subscribed, independent of the cache TTL.
* Status-only and avatar-only changes never produce `user.profile_changed`.
* Processing is read-only: it never sends a write request.

### 7.2 User details

All three calls are read-only.

* `users.getInfo(id | ids)` returns `UserInfo` from the same cached, batched EdgeAPI `users/info`
  record as `users.resolve()`; an unknown user is `null`. On top of the `UserRef` fields it carries
  `realName`, `firstName`, `lastName`, `email`, `title`, `phone`, `timezone { id, label?,
  offsetSeconds }`, `avatarUrl` (`image_512`, else `image_original`), `teamId` (the user's
  workspace), `status`, and the booleans `isBot`, `isAppUser`, `isExternal`, `isAdmin`, `isOwner`
  (owner or primary owner), `isGuest` (`is_restricted` or `is_ultra_restricted`) and
  `isDeactivated` (`deleted: true`: Slack shows the account as deactivated). Empty strings are
  omitted. Values are as fresh as the cache (one hour unless a profile change refreshed them).
* Custom profile fields are not in `users/info` (it returns `profile.fields: null`).
  `users.getProfile(id)` fetches them on demand with Web API `users.profile.get` and labels them
  with the workspace field definitions from `team.profile.get` (fetched once and cached for one
  hour; when that call fails, a field's label is its ID and its type is `text`). It returns
  `{ userId, fields, team?, department?, managerField? }`:
  * `fields`: `{ id, label, type, value, alt?, isHidden? }` for every field with a non-empty value,
    in definition order (fields without a definition last). `type` is Slack's (`text`, `user`,
    `date`, `link`, `options_list`, …).
  * `team` / `department`: the value of the first field whose label, compared case-insensitively
    without surrounding spaces and trailing `*`, is `team` / `department`; visible fields win over
    hidden ones.
  * `managerField`: a field of type `user` whose label is `manager` or whose `field_name` is
    `managerId`, else the first field labelled `manager` or `reports to`, with the same visibility
    preference.
  Profiles are cached for five minutes per user.
* `users.getManager(id)` resolves `managerField` lazily and returns the manager's `UserInfo`, or
  `null` when there is no manager field or it cannot be resolved to exactly one user:
  * only the first entry of a comma-separated value is considered;
  * a mention `<@U…>` is used as is; so is a bare user ID (`U…`/`W…`), but in a field that is not of
    type `user` only when it is ID-shaped (8 or more characters including a digit), so that a plain
    upper-case name is not taken for an ID;
  * an email is looked up with a people search for that email (`users.lookupByEmail` is not
    available to session tokens); the result is accepted only when exactly one hit's `email`
    equals it, case-insensitively;
  * any other text (a plain name) is not resolved.

### 7.3 User groups

`usergroups.list()` returns every active user group of the workspace as `UsergroupRef`:
`{ id, handle, name?, isMember? }`. It is read-only. `handle` has no leading `@`; `isMember` is
absent while the user's membership is unknown (same rule as `includesMe`, §6.4). A message mentions
a group with `<!subteam^{id}>`; a plain `@handle` is only text and notifies nobody.

* The list comes from Web API `usergroups.list`, the same data the user group preload reads. Once
  it was read completely, calls are answered from memory without a request. A call made while it is
  being read waits for that read; concurrent calls share one request. When the preload is off or
  failed, the first call reads the list.
* Groups known only from `subteam_*` frames do not count as a complete list.
* A read that fails fails the call with its error; it is never answered with an empty list, and the
  next call tries again. The preload stays best effort and never fails `start()`.
* `subteam_created`, `subteam_updated`, `subteam_members_changed` and `subteam_self_*` frames update
  the list. What a frame said while the list was being read wins over the response.
* A disabled group (`date_delete` other than `0`, or gone from a later complete read) and a group
  without a handle are left out. A known handle still renders mentions in old messages.
* After a reconnect that is not a fast reconnect, frames may have been missed: the next call reads
  the list again.

## 8. Origin and loop protection

* `origin`: `bot` (frame has `bot_id`), `other_user`, `this_client` (written by this SDK
  instance), `self_other_client` (the same account from elsewhere, including manual edits
  of SDK messages).
* Every write is registered **before** the request (`client_msg_id`, then `ts`, content
  hashes, active stream timestamps) so a fast echo cannot be misclassified.
* `this_client` echoes are not delivered unless explicitly requested.
* Automatic writes (made inside a handler) are limited to **5 per (channel, thread) per
  60 s**; beyond that writes fail with `LOOP_DETECTED` and `guard.loop_detected` fires.

## 9. Sending

* Markdown is sent as `markdown_text` (the `text` field is truncated at 4,000 characters).
* Server limits: ≤ **12,000** code points (`msg_too_long`) and ≤ ~12,000 characters after
  emoji expand to `:shortcode:` (`msg_blocks_too_long`). SDKs budget **11,500** effective
  characters (code points, newlines × 2, each emoji × 20) and split automatically,
  preferring blank lines → newlines → word boundaries outside code; code fences are closed
  and reopened, table headers repeated. On a length error, re-split at 0.8×.
* Same-channel posts are strictly FIFO; a global send semaphore (default 4) reserves one slot
  for interactive replies. Per-item deadline **75 s**, counted from when the post is taken off
  the channel queue: it covers the wait for a send slot and every HTTP attempt (four 15 s
  attempts plus back-off fit). A post that misses it fails with `NETWORK_TIMEOUT`, also while
  still waiting for a slot; the message states the deadline, the slot wait and how each attempt
  ended, and the error carries the attempt list (§12).
* `chat.postMessage` is idempotent per `client_msg_id`; a WebSocket echo carrying the same
  `client_msg_id` also confirms the send.
* `chat.update` / `chat.delete` retry `message_not_found` every **175 ms** up to **10** times,
  only within **2 s** of the message's creation.
* Posting advances the channel's read cursor; editing does not. `preserveUnreadCursor`
  latches `last_read` before the first concurrent post, and after the last one restores it
  with `conversations.mark` — only if the channel had unreads and the user did not read it
  meanwhile. Best effort.
* Streaming (session tokens cannot use `chat.startStream`): post a placeholder, then
  `chat.update` with at most one request in flight per stream, latest content wins, shared
  workspace rate. Intermediate updates close open code fences on a copy; past the budget the
  message is finalized and continued in a new message. Deleting a streamed message cancels
  the stream.

### 9.1 Agent attribution

Messages written through a session token are indistinguishable from the account owner's own
messages. An optional attribution line marks them as written by an agent. It is off by
default and is a self-declared display hint: any client can write the same block.

* Configured once on the client and overridable per write: `false` disables it for one
  write, a partial preset is merged over a preset default (only `review` over a custom
  default), and a custom line replaces the default. Two forms:
  * **Preset** `{ icon, name, role, review }` renders
    `{icon} {name} ({role}){suffix}`. `icon` defaults to `:robot_face:` (`null` omits it) and
    must be an emoji shortcode; `name` is required; `role` is optional; `name` and `role`
    are trimmed, single-line, at most 64 characters, and escaped (`&`, `<`, `>`).
  * **Custom** `{ text }`: mrkdwn written as given (at most 3,000 effective characters as
    measured in §9); `{self}` is replaced with `<@SELF>`. `text` may be a function of
    `{ selfUserId, channel, threadTs, review }`.
* `review` suffixes, where `<@SELF>` is the sending account:

  | `review` | Suffix |
  | :--- | :--- |
  | `confirmed` | ` · confirmed by <@SELF>` |
  | `unconfirmed` (default) | ` · sent for <@SELF> · not reviewed` |
  | `hidden` | none |

  `confirmed` is accepted only per write, never as the client default: the SDK cannot know
  that a person reviewed a message, so the caller must say so for each one.
* Both forms MUST reject `<!channel>`, `<!here>`, `<!everyone>` and `<!subteam^…>` with
  `INVALID_ARGUMENT`; client options are validated when the client is created. Scoped views
  (§11) MUST reject per-write overrides with `SCOPE_POLICY_VIOLATION`, so a tool cannot
  claim `confirmed` or drop the line.
* Wire format: `blocks` = `[attribution, body]`, where attribution is
  `{ type: "context", block_id: "gabriel.attribution.<review|custom>", elements: [{ type:
  "mrkdwn", text }] }` and body is `{ type: "markdown", text: <markdown> }` (Slack stores it
  as the same `rich_text` / `table` blocks as `markdown_text`). `text` carries a plain-text
  fallback of the body (at most 3,000 characters). Caller-supplied `blocks` get the
  attribution block prepended.
* Every write carries the block: each auto-chunked message, `chat.update`, and every stream
  placeholder, refresh and continuation (an update without it would remove the line).
  Chunk and stream budgets are reduced by the attribution's effective length.
* SDKs expose a pure renderer and `chat.previewAttribution(override?)` returning the exact
  `{ text, block }` that would be written (or `null` when disabled).

### 9.2 Files with a message

Uploading is three steps: `files.getUploadURL` (name and byte length) → POST the bytes to the
returned URL → `files.completeUpload`, which shares the files when a `channel` is given and carries
the share message's `client_msg_id` (§8).

* `files.upload` uploads one file; its `introMarkdown` is sent as a plain-text `rich_text` block
  (no Markdown formatting, no attribution).
* `files.uploadMany` shares **1–10** files in **one** message, in the order given, as the Slack
  client does when files are attached to a draft. Optional `markdown` is sent as a `markdown`
  block, after the attribution block when attribution is on (§9.1 rules, including scoped views
  rejecting overrides); with attribution on and no `markdown`, the message carries the attribution
  block alone. Every file is uploaded before `files.completeUpload` is called; a failed file fails
  the call before anything is shared and the error names the file (`file 2 of 3 (b.png): …`).
* The text must fit one message: `markdown` longer than the §9 budget (less the attribution line)
  fails with `MSG_TOO_LONG` before any upload. Arguments are validated before any request.
* The result names the share message's `ts` when `files[].shares.{public,private}[channel][].ts`
  is present in the response, else from this client's echo carrying the same `client_msg_id`,
  waited for up to `messageTimeoutMs` (default 5 s; not waited for while the socket is
  disconnected or stopped). The `ts` is registered as sent by this client, so `chat.update` /
  `chat.delete` on it behave as for any other message the SDK sent. It is absent when neither
  source names it in time.
* A share into a thread (either call) adds the thread to the activity list (§10.1), as `chat.send`
  does.
* Shares are not part of the same-channel FIFO (§9): a `chat.send` still queued for the channel can
  land after a share started later. Callers that need the order await the send first.
* Writes inside handlers count toward the loop guard (§8).

## 10. Recovery

* Watermarks per channel (and per watched thread) advance only on `message.created`, only up
  to the newest timestamp with nothing older still in flight or dropped; persisted with
  monotonic max-merge.
* Cold reconnect / restart with persisted state: buffer realtime frames, call `client.counts`,
  fetch `conversations.history(oldest = watermark)` for channels whose `latest` is newer
  (bounded pages), fetch `conversations.replies(oldest = threadWatermark)` for watched threads
  (thread replies never appear in channel history; `client.counts.latest` does not move for them)
  unless the thread-root check below shows nothing newer, look up the names of all recovered messages
  together (waiting at most **5 s**, independent of the per-event budget), deliver recovered
  messages with `delivery: "backfill"` in timestamp order before the buffered realtime frames, de-duplicate
  by `eventId`, and emit `connection.gap`.
* Fast reconnect: become ready immediately, then reconcile once after **2 s** the same way.
* **Read pool.** Every read of one recovery (channel history pages, the thread-root check, watched
  and extra thread pages) goes through one pool of `maxConcurrentReads` slots (Python
  `max_concurrent_reads`; default **3**, integers **1–16**: fractions round down, values outside
  are clamped, non-numbers mean the default). Requests start in the order they were queued; the
  pages of one channel or thread are read one after another (each needs the previous cursor). The
  outcome does not depend on the pool size: frames are delivered in timestamp order, and
  `channelsRecovered`, `threadsRecovered` and `unrecovered` list channels, then watched threads,
  then extra threads, each in their own order. Rate limits follow §4: a read fails as
  `rate_limited` only once its retries are used up.
* **Thread-root check.** Before reading watched and extra threads, the SDK reads their roots with
  `messages.list` (§10.2 batching: ≤ 50 roots and ≤ 20 channels per call). A thread whose root
  reports a `latest_reply` not newer than the thread's watermark (`after` for an extra thread) has
  no reply to recover and is not read; it is not listed in `threadsRecovered` or `unrecovered`.
  A thread without that signal (root not returned, no `latest_reply`, failed call) is read as
  before; a failed check is logged at `warn` and never makes the recovery fail.
* The application may name extra threads to read once during a blocking recovery (§10.3).
* A blocking recovery also looks for edits and deletions of earlier messages (§10.4).
* `connection.gap.recovered === false` lists every unrecovered range with a reason.
* A thread that no longer exists has nothing to recover. Slack answers `thread_not_found` once the
  root and every reply are deleted (while replies remain, the root is returned as a tombstone and
  the thread reads normally). When recovery reads a watched or extra thread (§10.3) and gets
  `thread_not_found`, the thread is **not** listed in `unrecovered` and does not affect `recovered`
  or `connection.ready.degraded`. Replies read from earlier pages are delivered as usual; without
  any, the thread is not in `threadsRecovered` either. Every other error is a failed read. This
  applies to recovery only: direct reads (`threads.getContext`, …) still fail with the error, and
  `threads.watch()` still resolves with `complete: false`.

### 10.1 Watched threads

A thread's replies are recovered directly (`conversations.replies`) only while the thread is
watched. Two independent lists feed it; a thread on both is fetched once, with one watermark.

* **Activity list** (bounded LRU, `watchedThreadsLimit`, default **100**): threads this client
  wrote in, and threads passed to `threads.subscribe()`. The least recently used thread is evicted
  when the list is full. Each thread keeps the time of its last activity: a write or subscription
  through this client, or a reply received (its `ts`, never later than now; a reply does not change
  the LRU order). With `watchedThreadsMaxAgeMs` (Python `watched_threads_max_age`, seconds; default
  none, `0` / negative / non-finite also none) a thread idle for longer leaves the list before the
  next recovery (and when a thread is added): it is not read, its stored watermark is deleted
  unless the explicit list holds it, and it can be named as an extra thread again. The list is
  persisted as `[{ channel, threadTs, lastActiveAt }]` (`lastActiveAt` in epoch ms); entries
  without `lastActiveAt` (written by earlier versions) count as active when loaded. `threads.subscribe()` / `unsubscribe()` also **write Slack state**
  (`subscriptions.thread.add` / `remove`): they change the user's Threads view and notifications.
* **Explicit list** (`threads.watch()` / `unwatch()`): local only. Never evicted by the LRU;
  bounded by `maxExplicitThreadWatches` (default **500**). Adding a new thread beyond the bound
  MUST fail with `SUBSCRIPTION_CAP_EXCEEDED` before any request is sent; watching an already
  watched thread is always allowed.

`threads.watch({ channel, threadTs, after? })`:

* Sends **no write request**: no `subscriptions.*`, no mark, no message. Invalid `channel` /
  `threadTs` / `after` fail with `INVALID_ARGUMENT`; a client that is not running (before
  `start()`, after `stop()`) fails with `INVALID_STATE`.
* The thread's watermark becomes the newer of its current watermark and `after` (default
  `threadTs`); it never moves back. Repeated calls are idempotent apart from that.
* The explicit list and the watermark are persisted in the state store before the call
  resolves; after a restart with the same store the thread takes part in cold-reconnect recovery
  and `connection.gap` like any watched thread.
* Immediately fetches `conversations.replies(oldest = watermark, inclusive = false)` (bounded
  pages, as for recovery) and delivers the replies like recovered messages: names looked up
  together, origin classified, `delivery: "backfill"`, timestamp order, de-duplicated by
  `eventId` against realtime and earlier deliveries, ordered per (channel, thread). Fetches for
  the same thread run one after another. Replies fetched this way move only the thread's
  watermark, never the channel's; replies already delivered (e.g. in realtime before the thread
  was watched) still count towards it.
* Resolves `{ recovered, complete }` once the handlers of every delivered event have finished
  (`recovered` = events delivered by this call, duplicates excluded). Called from inside an event
  handler it resolves once the events are queued, since waiting there could block the handler's
  own executor lane. Network or API failures and the page limit never throw: they resolve with
  `complete: false`, and the thread stays watched so the next recovery retries.

`threads.unwatch({ channel, threadTs })` removes the thread from the explicit list and its stored
watermark (unless the activity list still holds it); it calls nothing on Slack.
`threads.watched()` returns the explicit list with each thread's current watermark.

Slack may not push replies of threads the user is not subscribed to, but still pushes the parent's
`message_replied`. When `message.thread_meta_updated` arrives for an explicitly watched thread
with a `latestReplyTs` newer than the thread's watermark, and the `message.created` of that
reply has not been delivered within a grace period (`threadReplyGraceMs`, default **2 s**), the SDK
fetches the thread from its watermark exactly as `watch()` does. The `message.thread_meta_updated`
event itself is emitted as usual.

### 10.2 Reading past messages

Besides history and thread replies, the SDK reads three client endpoints. None of them marks
anything read, opens or closes a conversation, or writes in any other way.

* Direct conversations: `client.dms` (`count` ≤ 250, `include_closed`, `include_channel=true`,
  `exclude_bots=false`, `cursor`). Each entry yields the conversation (`isIm` / `isMpim`, the peer
  of a 1:1 DM), the timestamp of its newest message when reported, and whether it is open.
* Activity feed: `activity.feed` (`types` comma-separated, `limit` ≤ 50, `cursor`,
  `mode=chrono_reads_and_unreads`, or `chrono_unreads` with `unread_only=true`). Entries carry a
  key, a type (`at_user`, `at_user_group`, `at_channel`, `at_everyone`, `keyword`, `dm`,
  `thread_v2`, `message_reaction`, …), a feed timestamp, an unread flag and at most a pointer to a
  message (channel, ts, thread ts), never its content. Iteration is newest first, de-duplicated by
  key, and stops at the first entry older than the requested lower bound.
* Messages by timestamp: `messages.list` (`message_ids = [{ channel, timestamps }]`,
  `org_wide_aware=true`), at most **50** messages and **20** channels per call (more channels
  fail with `too_many_channels`). Activity entries are resolved to
  full messages this way; an entry whose message no longer exists is kept without a message.

History, thread, activity and search messages carry `mentions` and `mentionReasons` computed by
the rules of §6.4, and `linkPreviews` by the rules of §6.5 (their `markdown` excludes previews). History messages also carry the raw `subtype` and a deletion flag.

**Reactions.** Messages read from history, threads, by timestamp and from the activity feed carry
`reactions`, one entry per emoji in Slack's order, empty when there are none:

* `emoji` is the name without colons (`eyes`); a skin-tone suffix (`wave::skin-tone-2`) is kept.
* `count` is the total Slack reports. `users` are the people who reacted, with resolved names. Slack
  may truncate that list, so it can hold fewer than `count` entries.
* They come from the `reactions` (`[{ name, count, users }]`) of the message as it was read; the SDK
  never calls `reactions.get`. Names are looked up together with the other users of the page, and a
  user that cannot be resolved is kept as its ID alone.
* An entry whose `name`, `count` or `users` is missing or has the wrong type is skipped, without
  failing the message.

Search hits do not carry reactions, and `formattedTranscript` does not mention them.

**Threads.** `conversations.replies` returns the newest page first (oldest to newest within the
page), `next_cursor` leads to older replies, and every page repeats the root message.

* `threads.getContext({ channel, threadTs, limit, latest })` returns the root message, exactly once
  and always first, followed by the newest `limit` replies (default 50, at most 1000) from oldest
  to newest, without duplicates. `limit` does not count the root. `formattedTranscript` uses the
  same order. When `threadTs` is a reply and Slack's answer lacks the root, the thread is read again
  from the root.
* `latest` restricts it to replies older than that timestamp, which is itself excluded (sent as
  `latest` with `inclusive = false`). A malformed `latest` fails with `INVALID_ARGUMENT`. Slack still
  returns the root then, so a `latest` before the first reply yields the root alone.
* `hasMore` tells whether the thread has replies older than the returned ones. Passing the `ts` of the
  oldest returned reply as the next `latest` reads further back.
* `threads.iterateReplies` yields the root once and then the replies page by page as Slack returns
  them: from oldest to newest within a page, but newer pages before older ones. In a thread longer
  than one page the overall order is therefore **not** chronological.

### 10.3 Extra threads

Replies in threads the client never took part in are not in channel history and not on either list
of §10.1, so a recovery cannot see them. Slack has no read-only call that lists which old threads got
new replies, so the application decides which threads to read; the SDK only reads them.

`recovery.extraThreads(ctx: { cause })` (optional; Python `RecoveryOptions.extra_threads`) returns a
list (or a promise of one) of `{ channel, threadTs, after }`:

* Called **once** per blocking recovery (`cause` = `cold_resync` or `overflow`), before the
  recovery requests are sent; **never** for `fast_reconnect_reconcile` (events are replayed). Without
  the callback recovery is unchanged.
* A callback that throws, rejects or takes longer than `extraThreadsTimeoutMs` (default **5 s**)
  is logged at `warn` and treated as an empty list; the rest of the recovery is unaffected.
* Entries whose `channel` is not a channel ID or whose `threadTs` / `after` is not a timestamp are
  dropped (`warn`). Threads already watched (§10.1) are skipped, since they are recovered from their
  own watermark. Duplicates are merged, keeping the older `after`. More than `maxExtraThreads`
  (default **200**) threads are cut off and `connection.gap.truncated` is set.
* Each thread is read with `conversations.replies(oldest = after, inclusive = false)`, the same
  bounded pages as watched threads, in the recovery's read pool (§10), through the same Web API path
  (rate limits included), after the thread-root check (§10). Nothing else is called: no
  subscription, no mark, no write.
* Replies with `ts > after` join the recovered batch: one shared name lookup, `delivery:
  "backfill"`, timestamp order with channel history and watched threads, the same `eventId`
  de-duplication, all before `connection.ready`. A reply the tracked ranges already returned
  (e.g. a broadcast in channel history) is delivered once: extra threads are filtered once every
  channel and watched-thread read has finished.
* One-shot: the threads are not added to either list, move **no** watermark (channel or thread) and
  nothing about them is persisted.
* `connection.gap` includes them: a thread with replies is listed in `threadsRecovered`, a failed
  read in `unrecovered` (`channel`, `threadTs`, `fromTs = after`, `reason`), and their replies count
  towards `recoveredCount`. A thread deleted as a whole (`thread_not_found`) is not a failed read
  (§10). A gap that is only truncated is still reported.

### 10.4 Edits and deletions made while disconnected

Watermarks find new messages only. To find out what happened to earlier ones, the SDK remembers the
last `recentMessagesLimit` (Python `recent_messages_limit`; default **200**, integers **0–1000**,
`0` turns this off) messages it delivered as `message.created`: channel, `ts`, the `edited.ts` last
seen, and Slack's opaque version — never content. The list is persisted with the watermarks.

* Every blocking recovery (`cold_resync`, `overflow`) reads them again with `messages.list` (§10.2
  batching), in the recovery's read pool. `fast_reconnect_reconcile` does not: the gateway replays
  the frames.
* `cached_latest_updates` is one flat object `{ [ts]: version }` per call, also across channels;
  the version of a message without one is its `ts`. Slack answers with
  `messages_data[channel] = { messages, latest_updates, unchanged_messages }`: messages whose version
  still matches are only listed in `unchanged_messages`; the others come back whole, with their
  version in `latest_updates[ts]`.
* The version also moves for reactions, replies and previews. Only a message whose `edited.ts` is newer
  than the one remembered counts as edited → `message.updated` with `delivery: "backfill"` and
  `editedAt = edited.ts`, without `previousMarkdown`. `edited.ts` has a resolution of one second.
* A message that is a `tombstone`, or that is in neither list although Slack returned both lists for its
  channel, is deleted → `message.deleted` with `delivery: "backfill"`, without `previousMessage`.
  Handlers still running for it are cancelled (§6.3). When Slack returns no lists for the channel
  (e.g. the user left it), nothing is concluded.
* These events are delivered in order of `edited.ts` / deleted `ts`, before the recovered messages.
  An edit or deletion that already arrived in realtime is not delivered again, unless its event was
  dropped (overflow, shutdown) before a handler got it.
* `connection.gap.updatesRecovered` counts them (absent when 0); `recoveredCount` does not include
  them. A gap with only such events is reported too.
* A failed read is logged at `warn`; it changes neither `recovered` nor `unrecovered`.

## 11. Sandbox

`scope(policy)` returns a view with the same API where reads are limited to allow-listed
channels (history, thread context, messages by timestamp, direct conversations, activity
entries, file downloads, search hits), search can be disabled,
user groups (§7.3) readable under every policy, download size capped, writes limited to an action allow-list and — with
`trigger_thread_only` — to the channel and thread of the running handler's trigger, an
optional disclosure suffix is appended to written content, and an approval hook is consulted
for every write. Violations fail with `SCOPE_POLICY_VIOLATION` and are logged. Scoped views
never expose the low-level core.

The approval hook gets the action and its params; text is passed as the caller wrote it, before the
disclosure suffix (Python uses snake_case keys). Both upload calls use the action `files.upload`:

| Call | Params |
| :--- | :--- |
| `files.upload` | `{ filename, channel, threadTs, introMarkdown }` |
| `files.uploadMany` | `{ filenames, channel, threadTs, markdown }` |

`files.uploadMany` has no `filename`; a hook that checks file names reads `filenames` as well.
An `attribution` override, if given, is also passed and refused before the hook runs.

`toLLMContext()` separates metadata from body and marks the body as untrusted; sequences that
could close the envelope are neutralized. Link previews (§6.5) follow the body in their own
`<link_previews>` section, still inside the envelope, labelled as generated automatically and not
written by the sender. Forwarded messages (`forwarded`, §6.5) are not listed there but in a
`<forwarded_messages>` section before it, also inside the envelope, labelled as forwarded by the
sender and written by the named author, with the name and type of each file.

## 12. Errors

| Code | Retryable | Meaning |
| :--- | :---: | :--- |
| `RATE_LIMITED` | ✓ | 429 after retries |
| `NETWORK_TIMEOUT`, `SOCKET_CLOSED`, `SERVER_ERROR` | ✓ | transient transport failure after retries |
| `MESSAGE_NOT_FOUND_TRANSIENT`, `TOKEN_EXPIRED` | ✓ | handled internally |
| `AUTH_DEAD` | | root credential invalid |
| `NOT_IN_CHANNEL`, `CHANNEL_NOT_FOUND`, `PERMISSION_DENIED` | | access problems |
| `MSG_TOO_LONG`, `MSG_BLOCKS_TOO_LONG` | | only when auto-chunking is disabled |
| `SUBSCRIPTION_CAP_EXCEEDED`, `SCOPE_POLICY_VIOLATION`, `FILE_TOO_LARGE`, `LOOP_DETECTED` | | guard rejections |
| `HANDLER_TIMEOUT`, `CANCELLED`, `STREAM_CLOSED`, `QUEUE_OVERFLOW`, `STATE_STORE_UNAVAILABLE` | | lifecycle |
| `INVALID_ARGUMENT`, `INVALID_STATE`, `SLACK_API_ERROR` | | caller errors / unmapped Slack errors (`rawSlackError` holds the original) |

Retryable errors reaching the caller mean automatic retries were exhausted; callers SHOULD NOT
add another retry layer.

A `NETWORK_TIMEOUT`, `SERVER_ERROR` or `RATE_LIMITED` raised by the HTTP layer after its
retries, and a send that missed its deadline, carry `attempts`: one entry per HTTP attempt
with its `outcome` (`timeout`, `network`, `server_error`, `rate_limited`, `slack_error`,
`aborted`), its duration and a short `detail` — the transport's error code (`ECONNRESET`,
`UND_ERR_CONNECT_TIMEOUT`, `ConnectTimeout`, …), the HTTP status or the Slack error string,
never a URL, host or credential. The error message summarizes the same list.
