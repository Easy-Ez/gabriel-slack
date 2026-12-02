import { createPrivateKey, generateKeyPairSync, sign as cryptoSign, type JsonWebKey } from "node:crypto";
import { GabrielError } from "../errors.js";
import type { FetchLike } from "./types.js";

/**
 * Device Bound Session Credentials (DBSC, W3C draft) as Slack uses them
 * (spec/behavior.md §3.1).
 *
 * At sign-in Slack answers with `Secure-Session-Registration`; a client that registers a key
 * with `StartSession` gets a short-lived bound cookie (`dbd`, ~25–30 min) that every Web API
 * and WebSocket request must carry next to `d`. The client keeps it fresh by signing a
 * challenge with the same key (`RefreshSession`). A client that does not register keeps an
 * ordinary, unbound session.
 */

/** A bound cookie and when it stops being accepted (epoch ms; absent = unknown). */
export interface BoundCookie {
  name: string;
  value: string;
  expiresAt?: number;
}

/**
 * State of a device-bound session. Secret: holds the signing key and cookie values.
 * Refreshable only when `sessionId`, `refreshUrl` and `privateKey` are all present; a session
 * imported from a browser carries only the cookies and works until they expire.
 */
export interface DeviceBoundSession {
  /** `session_identifier` from `StartSession`. */
  sessionId?: string;
  /** Absolute `RefreshSession` URL. */
  refreshUrl?: string;
  /** ES256 (P-256) private key as JWK. Never log it. */
  privateKey?: JsonWebKey;
  /** Bound cookies (`dbd` on Slack). */
  cookies: BoundCookie[];
}

export interface RegistrationRequest {
  algorithms: string[];
  /** Absolute registration (`StartSession`) URL. */
  url: string;
  challenge: string;
  authorization?: string;
}

export interface SessionChallenge {
  challenge: string;
  sessionId?: string;
}

export const REGISTRATION_HEADERS = ["secure-session-registration", "sec-session-registration"] as const;
export const CHALLENGE_HEADERS = ["secure-session-challenge", "sec-session-challenge"] as const;

export function isRefreshable(s: DeviceBoundSession | undefined): s is DeviceBoundSession & Required<Pick<DeviceBoundSession, "sessionId" | "refreshUrl" | "privateKey">> {
  return !!s && !!s.sessionId && !!s.refreshUrl && !!s.privateKey;
}

/** Earliest expiry among the bound cookies, if any is known. */
export function boundExpiry(s: DeviceBoundSession | undefined): number | undefined {
  const times = (s?.cookies ?? []).map((c) => c.expiresAt).filter((t): t is number => typeof t === "number");
  return times.length ? Math.min(...times) : undefined;
}

const unquote = (v: string) => (v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1).replace(/\\(.)/g, "$1") : v);

function params(member: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of member.matchAll(/;\s*([a-z][a-z0-9_*-]*)\s*=\s*("(?:[^"\\]|\\.)*"|[^;,\s]+)/gi)) out[m[1]!.toLowerCase()] = unquote(m[2]!);
  return out;
}

/** Splits a structured-field list on top-level commas. */
function listMembers(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quoted) {
      if (ch === "\\") i++;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      out.push(value.slice(start, i));
      start = i + 1;
    }
  }
  out.push(value.slice(start));
  return out.map((s) => s.trim()).filter(Boolean);
}

function decodePath(path: string, base: string): string | undefined {
  let p = path;
  if (/^https?%3A/i.test(p)) {
    try {
      p = decodeURIComponent(p);
    } catch {
      return undefined;
    }
  }
  try {
    return new URL(p, base).toString();
  } catch {
    return undefined;
  }
}

/** Parses `Secure-Session-Registration: (ES256 RS256); path="…"; challenge="…"`. */
export function parseRegistration(value: string, responseUrl: string): RegistrationRequest[] {
  const out: RegistrationRequest[] = [];
  for (const member of listMembers(value)) {
    const inner = member.match(/^\(([^)]*)\)/);
    const p = params(member);
    const url = p.path ? decodePath(p.path, responseUrl) : undefined;
    if (!inner || !url || !p.challenge) continue;
    out.push({ algorithms: inner[1]!.trim().split(/\s+/).filter(Boolean), url, challenge: p.challenge, ...(p.authorization ? { authorization: p.authorization } : {}) });
  }
  return out;
}

/** Parses `Secure-Session-Challenge: "…";id="…"`. */
export function parseChallenge(value: string): SessionChallenge | undefined {
  for (const member of listMembers(value)) {
    const lead = member.match(/^"((?:[^"\\]|\\.)*)"/);
    if (!lead) continue;
    const p = params(member);
    return { challenge: unquote(`"${lead[1]}"`), ...(p.id ? { sessionId: p.id } : {}) };
  }
  return undefined;
}

export function challengeFrom(headers: Headers): SessionChallenge | undefined {
  for (const name of CHALLENGE_HEADERS) {
    const v = headers.get(name);
    if (v) return parseChallenge(v);
  }
  return undefined;
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** `typ: dbsc+jwt` proof: `{ jti: challenge }` signed with ES256. The public key rides along when registering. */
export function signProof(privateKey: JsonWebKey, challenge: string, opts: { includeKey?: boolean; authorization?: string } = {}): string {
  const key = createPrivateKey({ key: privateKey, format: "jwk" });
  const header: Record<string, unknown> = { alg: "ES256", typ: "dbsc+jwt" };
  if (opts.includeKey) header.jwk = { crv: privateKey.crv, kty: privateKey.kty, x: privateKey.x, y: privateKey.y };
  const payload: Record<string, unknown> = { jti: challenge };
  if (opts.authorization) payload.authorization = opts.authorization;
  const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
  const sig = cryptoSign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
  return `${input}.${b64u(sig)}`;
}

export function generateSessionKey(): JsonWebKey {
  return generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
}

/** Cookies set by a DBSC response, with their expiry. Deleted cookies have `value === ""`. */
export function setCookies(headers: Headers, now: number): BoundCookie[] {
  const raw = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  const out: BoundCookie[] = [];
  for (const line of raw) {
    const [nv, ...attrs] = line.split(";").map((s) => s.trim());
    const eq = nv!.indexOf("=");
    if (eq <= 0) continue;
    const cookie: BoundCookie = { name: nv!.slice(0, eq), value: nv!.slice(eq + 1) };
    let maxAge: number | undefined;
    let expires: number | undefined;
    for (const a of attrs) {
      const i = a.indexOf("=");
      const k = (i < 0 ? a : a.slice(0, i)).toLowerCase();
      const v = i < 0 ? "" : a.slice(i + 1);
      if (k === "max-age" && /^-?\d+$/.test(v)) maxAge = Number(v);
      else if (k === "expires" && !Number.isNaN(Date.parse(v))) expires = Date.parse(v);
    }
    const at = maxAge !== undefined ? now + maxAge * 1000 : expires;
    if (at !== undefined) cookie.expiresAt = at;
    if (cookie.value === "" || (at !== undefined && at <= now)) cookie.value = "";
    out.push(cookie);
  }
  return out;
}

export interface DbscDeps {
  fetch: FetchLike;
  userAgent: string;
  now?: () => number;
}

/** Same-origin headers a browser sends on DBSC requests. */
function dbscHeaders(deps: DbscDeps, url: string, cookie: string): Record<string, string> {
  return {
    "User-Agent": deps.userAgent,
    Origin: new URL(url).origin,
    Cookie: cookie,
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-Mode": "no-cors",
    "Sec-Fetch-Dest": "empty",
  };
}

const cookieHeaderOf = (cookies: Record<string, string>) =>
  Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");

/**
 * Registers a new key for the session (`POST StartSession` with a signed proof) and returns
 * the bound session. `cookies` are the session's cookies at sign-in (at least `d`).
 */
export async function startSession(deps: DbscDeps, reg: RegistrationRequest, cookies: Record<string, string>, signal?: AbortSignal): Promise<DeviceBoundSession> {
  if (!reg.algorithms.includes("ES256")) throw new GabrielError("INVALID_STATE", "device-bound session registration does not offer ES256");
  const now = deps.now ?? Date.now;
  const privateKey = generateSessionKey();
  let resp: Response;
  try {
    resp = await deps.fetch(reg.url, {
      method: "POST",
      redirect: "manual",
      headers: {
        ...dbscHeaders(deps, reg.url, cookieHeaderOf(cookies)),
        "Secure-Session-Response": signProof(privateKey, reg.challenge, { includeKey: true, ...(reg.authorization ? { authorization: reg.authorization } : {}) }),
      },
      signal: signal ?? AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new GabrielError("NETWORK_TIMEOUT", "device-bound session registration failed", { cause: err });
  }
  const text = await resp.text().catch(() => "");
  if (!resp.ok) throw new GabrielError("SERVER_ERROR", `device-bound session registration rejected (HTTP ${resp.status})`);
  let cfg: { session_identifier?: unknown; refresh_url?: unknown; credentials?: Array<{ type?: unknown; name?: unknown }> };
  try {
    cfg = JSON.parse(text) as typeof cfg;
  } catch {
    throw new GabrielError("SERVER_ERROR", "device-bound session registration returned a non-JSON body");
  }
  if (typeof cfg.session_identifier !== "string" || typeof cfg.refresh_url !== "string") {
    throw new GabrielError("SERVER_ERROR", "device-bound session registration returned no session_identifier / refresh_url");
  }
  const names = new Set((cfg.credentials ?? []).filter((c) => c.type === "cookie" && typeof c.name === "string").map((c) => c.name as string));
  const bound = setCookies(resp.headers, now()).filter((c) => names.has(c.name) && c.value !== "");
  if (bound.length === 0) throw new GabrielError("SERVER_ERROR", "device-bound session registration set no bound cookie");
  return { sessionId: cfg.session_identifier, refreshUrl: new URL(cfg.refresh_url, reg.url).toString(), privateKey, cookies: bound };
}

/** Result of asking the refresh endpoint for a challenge (the standard first step of a refresh). */
export interface RefreshChallengeResult {
  /** The challenge to sign, when the endpoint answered 403 + `Secure-Session-Challenge`. */
  challenge?: SessionChallenge;
  /** The renewed session, when the endpoint refreshed without asking for a proof. */
  renewed?: DeviceBoundSession;
  /** HTTP status of the answer. */
  status: number;
}

function refreshHeaders(deps: DbscDeps, session: DeviceBoundSession & { refreshUrl: string; sessionId: string }, cookie: string): Record<string, string> {
  return { ...dbscHeaders(deps, session.refreshUrl, cookie), "Sec-Secure-Session-Id": session.sessionId };
}

async function postRefresh(deps: DbscDeps, url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<Response> {
  try {
    const resp = await deps.fetch(url, { method: "POST", redirect: "manual", headers, signal: signal ?? AbortSignal.timeout(15_000) });
    await resp.body?.cancel().catch(() => {});
    return resp;
  } catch (err) {
    throw new GabrielError("NETWORK_TIMEOUT", "device-bound session refresh failed", { cause: err });
  }
}

/** The session with the bound cookies the response set, or `undefined` when it set none. */
function withRenewedCookies(session: DeviceBoundSession, resp: Response, now: number): DeviceBoundSession | undefined {
  const fresh = new Map(setCookies(resp.headers, now).map((c) => [c.name, c]));
  const cookies = session.cookies.map((c) => fresh.get(c.name) ?? c);
  const updated = cookies.some((c, i) => c !== session.cookies[i] && c.value !== "");
  return updated ? { ...session, cookies: cookies.filter((c) => c.value !== "") } : undefined;
}

/**
 * Standard first step of a refresh (W3C DBSC): `POST RefreshSession` with
 * `Sec-Secure-Session-Id` and no proof. The server answers 403 + `Secure-Session-Challenge`
 * (or refreshes right away). Any other answer leaves `challenge` and `renewed` unset; a 5xx
 * throws `SERVER_ERROR`.
 */
export async function requestRefreshChallenge(deps: DbscDeps, session: DeviceBoundSession, cookie: string, signal?: AbortSignal): Promise<RefreshChallengeResult> {
  if (!isRefreshable(session)) throw new GabrielError("INVALID_STATE", "this device-bound session has no signing key; sign in again");
  const resp = await postRefresh(deps, session.refreshUrl, refreshHeaders(deps, session, cookie), signal);
  if (resp.status >= 500) throw new GabrielError("SERVER_ERROR", `device-bound session refresh failed (HTTP ${resp.status})`);
  if (resp.ok) {
    const renewed = withRenewedCookies(session, resp, (deps.now ?? Date.now)());
    return renewed ? { renewed, status: resp.status } : { status: resp.status };
  }
  const challenge = resp.status === 403 ? challengeFrom(resp.headers) : undefined;
  if (challenge && challenge.sessionId !== undefined && challenge.sessionId !== session.sessionId) return { status: resp.status };
  return challenge ? { challenge, status: resp.status } : { status: resp.status };
}

/**
 * Refreshes the bound cookies: `POST RefreshSession` with `Sec-Secure-Session-Id` and a proof
 * signed over `challenge`. `cookie` is the request's Cookie header (`d` plus the bound cookies
 * that have not expired). When the server answers 403 with a new challenge (the one signed was
 * stale), it is signed and sent once more. Returns the session with updated cookies.
 */
export async function refreshSession(
  deps: DbscDeps,
  session: DeviceBoundSession,
  cookie: string,
  challenge: string,
  signal?: AbortSignal,
): Promise<DeviceBoundSession> {
  if (!isRefreshable(session)) throw new GabrielError("INVALID_STATE", "this device-bound session has no signing key; sign in again");
  const now = deps.now ?? Date.now;
  let current = challenge;
  for (let attempt = 0; ; attempt++) {
    const resp = await postRefresh(deps, session.refreshUrl, { ...refreshHeaders(deps, session, cookie), "Secure-Session-Response": signProof(session.privateKey, current) }, signal);
    if (resp.ok) {
      const renewed = withRenewedCookies(session, resp, now());
      if (!renewed) throw new GabrielError("AUTH_DEAD", "device-bound session refresh set no new bound cookie");
      return renewed;
    }
    const next = resp.status === 403 && attempt === 0 ? challengeFrom(resp.headers) : undefined;
    if (next && next.challenge !== current && (next.sessionId === undefined || next.sessionId === session.sessionId)) {
      current = next.challenge;
      continue;
    }
    throw new GabrielError(resp.status >= 500 ? "SERVER_ERROR" : "AUTH_DEAD", `device-bound session refresh rejected (HTTP ${resp.status})`);
  }
}
