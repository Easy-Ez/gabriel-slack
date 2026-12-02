"""Device Bound Session Credentials (DBSC, W3C draft) as Slack uses them (spec/behavior.md §3.1).

Port of ``sdks/node/src/core/dbsc.ts``. At sign-in Slack answers with
``Secure-Session-Registration``; a client that registers a key with ``StartSession`` gets a
short-lived bound cookie (``dbd``, ~25–30 min) that every Web API and WebSocket request must
carry next to ``d``. The client keeps it fresh by signing a challenge with the same key
(``RefreshSession``). A client that does not register keeps an ordinary, unbound session.
"""

from __future__ import annotations

import base64
import json
import re
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from email.utils import parsedate_to_datetime
from typing import Any
from urllib.parse import unquote, urljoin, urlsplit

import httpx
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

from ..errors import GabrielError
from ..util.aio import AbortSignal, race_signal
from ..util.redact import redact_secret

REGISTRATION_HEADERS = ("secure-session-registration", "sec-session-registration")
CHALLENGE_HEADERS = ("secure-session-challenge", "sec-session-challenge")

_TIMEOUT = 15.0

#: An EC P-256 private key as a JWK (``kty``, ``crv``, ``x``, ``y``, ``d``). Secret.
Jwk = dict[str, str]


@dataclass(slots=True, kw_only=True)
class BoundCookie:
    """A bound cookie and when it stops being accepted (epoch ms; ``None`` = unknown)."""

    name: str
    value: str = field(repr=False)
    expires_at: int | None = None

    def __repr__(self) -> str:
        return f"BoundCookie(name={self.name!r}, value={redact_secret(self.value)!r}, expires_at={self.expires_at!r})"


@dataclass(slots=True, kw_only=True)
class DeviceBoundSession:
    """State of a device-bound session. Secret: holds the signing key and cookie values.

    Refreshable only when ``session_id``, ``refresh_url`` and ``private_key`` are all present; a
    session imported from a browser carries only the cookies and works until they expire.
    """

    cookies: list[BoundCookie]
    #: ``session_identifier`` from ``StartSession``.
    session_id: str | None = None
    #: Absolute ``RefreshSession`` URL.
    refresh_url: str | None = None
    #: ES256 (P-256) private key as JWK. Never log it.
    private_key: Jwk | None = field(default=None, repr=False)

    def __repr__(self) -> str:
        return (
            f"DeviceBoundSession(cookies={self.cookies!r}, session_id={redact_secret(self.session_id)!r}, "
            f"refresh_url={self.refresh_url!r}, private_key={'<redacted>' if self.private_key else None})"
        )

    def to_json(self) -> dict[str, Any]:
        """The ``deviceBoundSession`` shape of ``auth.json`` (shared with the Node CLI)."""
        out: dict[str, Any] = {}
        if self.session_id is not None:
            out["sessionId"] = self.session_id
        if self.refresh_url is not None:
            out["refreshUrl"] = self.refresh_url
        if self.private_key is not None:
            out["privateKey"] = dict(self.private_key)
        out["cookies"] = [
            {"name": c.name, "value": c.value, **({"expiresAt": c.expires_at} if c.expires_at is not None else {})}
            for c in self.cookies
        ]
        return out

    @classmethod
    def from_json(cls, raw: Any) -> DeviceBoundSession | None:
        """Parses the ``auth.json`` shape; ``None`` when it holds no usable bound cookie."""
        if not isinstance(raw, Mapping):
            return None
        cookies: list[BoundCookie] = []
        for c in raw.get("cookies") or []:
            if not isinstance(c, Mapping):
                continue
            name, value, exp = c.get("name"), c.get("value"), c.get("expiresAt")
            if isinstance(name, str) and isinstance(value, str) and value:
                expires_at = int(exp) if isinstance(exp, int | float) and not isinstance(exp, bool) else None
                cookies.append(BoundCookie(name=name, value=value, expires_at=expires_at))
        if not cookies:
            return None
        sid, url, key = raw.get("sessionId"), raw.get("refreshUrl"), raw.get("privateKey")
        return cls(
            cookies=cookies,
            session_id=sid if isinstance(sid, str) else None,
            refresh_url=url if isinstance(url, str) else None,
            private_key={str(k): str(v) for k, v in key.items()} if isinstance(key, Mapping) else None,
        )


@dataclass(frozen=True, slots=True, kw_only=True)
class RegistrationRequest:
    algorithms: list[str]
    #: Absolute registration (``StartSession``) URL.
    url: str
    challenge: str = field(repr=False)
    authorization: str | None = field(default=None, repr=False)


@dataclass(frozen=True, slots=True, kw_only=True)
class SessionChallenge:
    challenge: str = field(repr=False)
    session_id: str | None = None


def is_refreshable(s: DeviceBoundSession | None) -> bool:
    return s is not None and bool(s.session_id) and bool(s.refresh_url) and bool(s.private_key)


def bound_expiry(s: DeviceBoundSession | None) -> int | None:
    """Earliest expiry among the bound cookies (epoch ms), if any is known."""
    times = [c.expires_at for c in (s.cookies if s else []) if c.expires_at is not None]
    return min(times) if times else None


def _unquote_sf(v: str) -> str:
    if len(v) >= 2 and v.startswith('"') and v.endswith('"'):
        return re.sub(r"\\(.)", r"\1", v[1:-1])
    return v


_PARAM = re.compile(r';\s*([a-z][a-z0-9_*-]*)\s*=\s*("(?:[^"\\]|\\.)*"|[^;,\s]+)', re.IGNORECASE)


def _params(member: str) -> dict[str, str]:
    return {m.group(1).lower(): _unquote_sf(m.group(2)) for m in _PARAM.finditer(member)}


def _list_members(value: str) -> list[str]:
    """Splits a structured-field list on top-level commas."""
    out: list[str] = []
    depth = 0
    quoted = False
    start = 0
    i = 0
    while i < len(value):
        ch = value[i]
        if quoted:
            if ch == "\\":
                i += 1
            elif ch == '"':
                quoted = False
        elif ch == '"':
            quoted = True
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        elif ch == "," and depth == 0:
            out.append(value[start:i])
            start = i + 1
        i += 1
    out.append(value[start:])
    return [s.strip() for s in out if s.strip()]


def _decode_path(path: str, base: str) -> str | None:
    p = unquote(path) if re.match(r"^https?%3A", path, re.IGNORECASE) else path
    try:
        url = urljoin(base, p)
    except ValueError:
        return None
    return url if urlsplit(url).scheme in ("http", "https") else None


def parse_registration(value: str, response_url: str) -> list[RegistrationRequest]:
    """Parses ``Secure-Session-Registration: (ES256 RS256); path="…"; challenge="…"``."""
    out: list[RegistrationRequest] = []
    for member in _list_members(value):
        inner = re.match(r"^\(([^)]*)\)", member)
        p = _params(member)
        url = _decode_path(p["path"], response_url) if p.get("path") else None
        if inner is None or url is None or not p.get("challenge"):
            continue
        out.append(
            RegistrationRequest(
                algorithms=inner.group(1).split(),
                url=url,
                challenge=p["challenge"],
                authorization=p.get("authorization") or None,
            )
        )
    return out


def parse_challenge(value: str) -> SessionChallenge | None:
    """Parses ``Secure-Session-Challenge: "…";id="…"``."""
    for member in _list_members(value):
        lead = re.match(r'^"((?:[^"\\]|\\.)*)"', member)
        if lead is None:
            continue
        p = _params(member)
        return SessionChallenge(challenge=_unquote_sf(f'"{lead.group(1)}"'), session_id=p.get("id") or None)
    return None


def challenge_from(headers: httpx.Headers) -> SessionChallenge | None:
    for name in CHALLENGE_HEADERS:
        v = headers.get(name)
        if v:
            return parse_challenge(v)
    return None


def _b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64u_decode(data: str) -> bytes:
    return base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))


def _int_bytes(n: int) -> bytes:
    return n.to_bytes(32, "big")


def generate_session_key() -> Jwk:
    """A fresh P-256 private key as a JWK (same shape as Node's ``KeyObject.export({format: "jwk"})``)."""
    key = ec.generate_private_key(ec.SECP256R1())
    pub = key.public_key().public_numbers()
    return {
        "kty": "EC",
        "x": _b64u(_int_bytes(pub.x)),
        "y": _b64u(_int_bytes(pub.y)),
        "crv": "P-256",
        "d": _b64u(_int_bytes(key.private_numbers().private_value)),
    }


def public_jwk(private_key: Jwk) -> Jwk:
    return {"crv": private_key["crv"], "kty": private_key["kty"], "x": private_key["x"], "y": private_key["y"]}


def _load_private_key(jwk: Jwk) -> ec.EllipticCurvePrivateKey:
    if jwk.get("kty") != "EC" or jwk.get("crv") != "P-256" or "d" not in jwk:
        raise GabrielError("INVALID_ARGUMENT", "device-bound session key must be an EC P-256 private JWK")
    return ec.derive_private_key(int.from_bytes(_b64u_decode(jwk["d"]), "big"), ec.SECP256R1())


def sign_proof(private_key: Jwk, challenge: str, *, include_key: bool = False, authorization: str | None = None) -> str:
    """``typ: dbsc+jwt`` proof: ``{"jti": challenge}`` signed with ES256.

    The public key rides along (``include_key``) when registering.
    """
    key = _load_private_key(private_key)
    header: dict[str, Any] = {"alg": "ES256", "typ": "dbsc+jwt"}
    if include_key:
        header["jwk"] = public_jwk(private_key)
    payload: dict[str, Any] = {"jti": challenge}
    if authorization:
        payload["authorization"] = authorization
    signing_input = (
        f"{_b64u(json.dumps(header, separators=(',', ':')).encode())}."
        f"{_b64u(json.dumps(payload, separators=(',', ':')).encode())}"
    )
    r, s = decode_dss_signature(key.sign(signing_input.encode("ascii"), ec.ECDSA(hashes.SHA256())))
    return f"{signing_input}.{_b64u(_int_bytes(r) + _int_bytes(s))}"


def _parse_expires(v: str) -> int | None:
    try:
        return int(parsedate_to_datetime(v).timestamp() * 1000)
    except (TypeError, ValueError, IndexError):
        return None


def set_cookies(headers: httpx.Headers, now_ms: int) -> list[BoundCookie]:
    """Cookies set by a DBSC response, with their expiry. Deleted cookies have ``value == ""``."""
    out: list[BoundCookie] = []
    for line in headers.get_list("set-cookie"):
        nv, *attrs = [s.strip() for s in line.split(";")]
        name, sep, value = nv.partition("=")
        if not sep or not name:
            continue
        max_age: int | None = None
        expires: int | None = None
        for a in attrs:
            k, _, v = a.partition("=")
            k = k.lower()
            if k == "max-age" and re.fullmatch(r"-?\d+", v):
                max_age = int(v)
            elif k == "expires":
                expires = _parse_expires(v)
        at = now_ms + max_age * 1000 if max_age is not None else expires
        cookie = BoundCookie(name=name, value=value, expires_at=at)
        if cookie.value == "" or (at is not None and at <= now_ms):
            cookie.value = ""
        out.append(cookie)
    return out


def _now_ms() -> int:
    return int(time.time() * 1000)


def _dbsc_headers(user_agent: str, url: str, cookie: str) -> dict[str, str]:
    """Same-origin headers a browser sends on DBSC requests."""
    parts = urlsplit(url)
    return {
        "User-Agent": user_agent,
        "Origin": f"{parts.scheme}://{parts.netloc}",
        "Cookie": cookie,
        "Sec-Fetch-Site": "same-origin",
        "Sec-Fetch-Mode": "no-cors",
        "Sec-Fetch-Dest": "empty",
    }


async def start_session(
    http: httpx.AsyncClient,
    user_agent: str,
    reg: RegistrationRequest,
    cookies: Mapping[str, str],
    *,
    signal: AbortSignal | None = None,
    now_ms: Callable[[], int] = _now_ms,
) -> DeviceBoundSession:
    """Registers a new key for the session (``POST StartSession`` with a signed proof).

    ``cookies`` are the session's cookies at sign-in (at least ``d``).
    """
    if "ES256" not in reg.algorithms:
        raise GabrielError("INVALID_STATE", "device-bound session registration does not offer ES256")
    private_key = generate_session_key()
    proof = sign_proof(private_key, reg.challenge, include_key=True, authorization=reg.authorization)
    cookie = "; ".join(f"{k}={v}" for k, v in cookies.items())
    try:
        request = http.post(
            reg.url,
            headers={**_dbsc_headers(user_agent, reg.url, cookie), "Secure-Session-Response": proof},
            follow_redirects=False,
            timeout=_TIMEOUT,
        )
        resp = await race_signal(request, signal)
    except GabrielError:
        raise
    except Exception as err:
        raise GabrielError("NETWORK_TIMEOUT", "device-bound session registration failed", cause=err) from err
    if not resp.is_success:
        raise GabrielError("SERVER_ERROR", f"device-bound session registration rejected (HTTP {resp.status_code})")
    try:
        cfg: Any = resp.json()
    except ValueError:
        raise GabrielError("SERVER_ERROR", "device-bound session registration returned a non-JSON body") from None
    if not isinstance(cfg, dict):
        cfg = {}
    sid, refresh = cfg.get("session_identifier"), cfg.get("refresh_url")
    if not isinstance(sid, str) or not isinstance(refresh, str):
        raise GabrielError(
            "SERVER_ERROR", "device-bound session registration returned no session_identifier / refresh_url"
        )
    names = {
        c.get("name")
        for c in (cfg.get("credentials") or [])
        if isinstance(c, dict) and c.get("type") == "cookie" and isinstance(c.get("name"), str)
    }
    bound = [c for c in set_cookies(resp.headers, now_ms()) if c.name in names and c.value]
    if not bound:
        raise GabrielError("SERVER_ERROR", "device-bound session registration set no bound cookie")
    return DeviceBoundSession(
        cookies=bound, session_id=sid, refresh_url=urljoin(reg.url, refresh), private_key=private_key
    )


@dataclass(frozen=True)
class RefreshChallengeResult:
    """Result of asking the refresh endpoint for a challenge (the standard first step of a refresh)."""

    status: int
    #: The challenge to sign, when the endpoint answered 403 + ``Secure-Session-Challenge``.
    challenge: SessionChallenge | None = None
    #: The renewed session, when the endpoint refreshed without asking for a proof.
    renewed: DeviceBoundSession | None = None


def _refresh_headers(user_agent: str, session: DeviceBoundSession, cookie: str) -> dict[str, str]:
    return {
        **_dbsc_headers(user_agent, session.refresh_url or "", cookie),
        "Sec-Secure-Session-Id": session.session_id or "",
    }


async def _post_refresh(http: httpx.AsyncClient, url: str, headers: dict[str, str]) -> httpx.Response:
    try:
        return await http.post(url, headers=headers, follow_redirects=False, timeout=_TIMEOUT)
    except Exception as err:
        raise GabrielError("NETWORK_TIMEOUT", "device-bound session refresh failed", cause=err) from err


def _with_renewed_cookies(session: DeviceBoundSession, resp: httpx.Response, now: int) -> DeviceBoundSession | None:
    fresh = {c.name: c for c in set_cookies(resp.headers, now)}
    cookies = [fresh.get(c.name, c) for c in session.cookies]
    if not any(c is not old and c.value for c, old in zip(cookies, session.cookies, strict=True)):
        return None
    return DeviceBoundSession(
        cookies=[c for c in cookies if c.value],
        session_id=session.session_id,
        refresh_url=session.refresh_url,
        private_key=session.private_key,
    )


def _require_refreshable(session: DeviceBoundSession) -> None:
    if not is_refreshable(session) or session.refresh_url is None or session.private_key is None:
        raise GabrielError("INVALID_STATE", "this device-bound session has no signing key; sign in again")


async def request_refresh_challenge(
    http: httpx.AsyncClient,
    user_agent: str,
    session: DeviceBoundSession,
    cookie: str,
    *,
    now_ms: Callable[[], int] = _now_ms,
) -> RefreshChallengeResult:
    """Standard first step of a refresh (W3C DBSC): ``POST RefreshSession`` without a proof.

    The server answers 403 + ``Secure-Session-Challenge`` (or refreshes right away). Any other
    answer leaves ``challenge`` and ``renewed`` unset; a 5xx raises ``SERVER_ERROR``.
    """
    _require_refreshable(session)
    resp = await _post_refresh(http, session.refresh_url or "", _refresh_headers(user_agent, session, cookie))
    status = resp.status_code
    if status >= 500:
        raise GabrielError("SERVER_ERROR", f"device-bound session refresh failed (HTTP {status})")
    if resp.is_success:
        return RefreshChallengeResult(status=status, renewed=_with_renewed_cookies(session, resp, now_ms()))
    challenge = challenge_from(resp.headers) if status == 403 else None
    if challenge is not None and challenge.session_id is not None and challenge.session_id != session.session_id:
        challenge = None
    return RefreshChallengeResult(status=status, challenge=challenge)


async def refresh_session(
    http: httpx.AsyncClient,
    user_agent: str,
    session: DeviceBoundSession,
    cookie: str,
    challenge: str,
    *,
    now_ms: Callable[[], int] = _now_ms,
) -> DeviceBoundSession:
    """Refreshes the bound cookies: ``POST RefreshSession`` with ``Sec-Secure-Session-Id`` and a proof.

    ``cookie`` is the request's Cookie header (``d`` plus the bound cookies that have not
    expired). When the server answers 403 with a new challenge (the one signed was stale), it is
    signed and sent once more. Returns the session with updated cookies.
    """
    _require_refreshable(session)
    assert session.private_key is not None
    current = challenge
    for attempt in range(2):
        resp = await _post_refresh(
            http,
            session.refresh_url or "",
            {
                **_refresh_headers(user_agent, session, cookie),
                "Secure-Session-Response": sign_proof(session.private_key, current),
            },
        )
        if resp.is_success:
            renewed = _with_renewed_cookies(session, resp, now_ms())
            if renewed is None:
                raise GabrielError("AUTH_DEAD", "device-bound session refresh set no new bound cookie")
            return renewed
        nxt = challenge_from(resp.headers) if resp.status_code == 403 and attempt == 0 else None
        if (
            nxt is not None
            and nxt.challenge != current
            and (nxt.session_id is None or nxt.session_id == session.session_id)
        ):
            current = nxt.challenge
            continue
        raise GabrielError(
            "SERVER_ERROR" if resp.status_code >= 500 else "AUTH_DEAD",
            f"device-bound session refresh rejected (HTTP {resp.status_code})",
        )
    raise GabrielError("AUTH_DEAD", "device-bound session refresh rejected")
