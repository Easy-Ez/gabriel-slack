"""Device-bound sessions (DBSC, spec §3.1). Port of sdks/node/test/device-bound.test.ts."""

from __future__ import annotations

import asyncio
import base64
import json
import time
from collections.abc import Callable
from typing import Any

import httpx
import pytest

from gabriel.cli.session_store import parse_curl_for_session
from gabriel.core.auth import BOUND_COOKIE_REFRESH_LEAD, AuthDead, AuthEvent, AuthOptions, AuthRefreshed
from gabriel.core.core import GabrielCore
from gabriel.core.dbsc import (
    BoundCookie,
    DeviceBoundSession,
    generate_session_key,
    parse_challenge,
    parse_registration,
    public_jwk,
    refresh_session,
    set_cookies,
    sign_proof,
)
from gabriel.errors import GabrielError
from gabriel.util.redact import scrub_secrets
from harness import COOKIE, FakeSlack, until, verify_es256

MakeCore = Callable[..., GabrielCore]
REFRESH_URL = "https://slack.test/dbsc/RefreshSession"


def now_ms() -> int:
    return int(time.time() * 1000)


def b64u_json(part: str) -> Any:
    return json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))


def bound_session(
    slack: FakeSlack,
    *,
    ttl_ms: int = 1_700_000,
    max_age_ms: int = 1_700_000,
    refresh_status: int = 200,
    client_expires_at: int | None = None,
) -> DeviceBoundSession:
    """A session this client registered: it holds the key."""
    private_key = generate_session_key()
    name, value, expires_at = slack.bind(
        public_jwk(private_key), ttl_ms=ttl_ms, max_age_ms=max_age_ms, refresh_status=refresh_status
    )
    return DeviceBoundSession(
        cookies=[
            BoundCookie(name=name, value=value, expires_at=client_expires_at if client_expires_at else expires_at)
        ],
        session_id="1234567890",
        refresh_url=REFRESH_URL,
        private_key=private_key,
    )


def core_for(make_core: MakeCore, slack: FakeSlack, binding: DeviceBoundSession | None = None) -> GabrielCore:
    return make_core(slack, auth=AuthOptions(cookie_d=COOKIE, device_bound_session=binding), max_http_retries=1)


def events(core: GabrielCore) -> list[AuthEvent]:
    out: list[AuthEvent] = []
    core.on_auth_event(out.append)
    return out


def ok(_f: dict[str, str], _n: int) -> dict[str, Any]:
    return {"ok": True}


async def raises(awaitable: Any) -> GabrielError:
    with pytest.raises(GabrielError) as exc:
        await awaitable
    return exc.value


# -- protocol helpers ------------------------------------------------------------------------


def test_parses_slack_registration_header_and_ignores_incomplete_members() -> None:
    regs = parse_registration(
        '(ES256 RS256); path="https%3A%2F%2Fslack.com%2Fdbsc%2FStartSession"; challenge="abc", '
        '(ES256); challenge="no-path"',
        "https://slack.com/",
    )
    assert len(regs) == 1
    assert regs[0].algorithms == ["ES256", "RS256"]
    assert regs[0].url == "https://slack.com/dbsc/StartSession"
    assert regs[0].challenge == "abc"
    reg = parse_registration(
        '(ES256); path="/dbsc/StartSession"; challenge="c"; authorization="tok"', "https://slack.com/x"
    )
    assert reg[0].url == "https://slack.com/dbsc/StartSession"
    assert reg[0].authorization == "tok"


def test_parses_a_challenge_with_its_session_id() -> None:
    c = parse_challenge('"c-1";id="1234"')
    assert c is not None and (c.challenge, c.session_id) == ("c-1", "1234")
    c2 = parse_challenge('"c-2"')
    assert c2 is not None and (c2.challenge, c2.session_id) == ("c-2", None)
    assert parse_challenge("garbage") is None


def test_reads_set_cookie_expiry_from_max_age_or_expires_and_marks_deletions() -> None:
    h = httpx.Headers(
        [
            ("set-cookie", "dbd=v1; Max-Age=60; Path=/"),
            ("set-cookie", "x=v2; Expires=Wed, 01 Jan 2031 00:00:00 GMT"),
            ("set-cookie", "gone=v3; Max-Age=0"),
        ]
    )
    now = 1_000_000
    got = [(c.name, c.value, c.expires_at) for c in set_cookies(h, now)]
    assert got == [("dbd", "v1", now + 60_000), ("x", "v2", 1_924_992_000_000), ("gone", "", now)]


def test_signs_an_es256_dbsc_jwt_proof_that_verifies() -> None:
    key = generate_session_key()
    assert set(key) == {"kty", "crv", "x", "y", "d"}
    jwt = sign_proof(key, "challenge-x", include_key=True)
    h, p, sig = jwt.split(".")
    assert b64u_json(h) == {"alg": "ES256", "typ": "dbsc+jwt", "jwk": public_jwk(key)}
    assert b64u_json(p) == {"jti": "challenge-x"}
    assert verify_es256(public_jwk(key), f"{h}.{p}", sig)
    assert "jwk" not in b64u_json(sign_proof(key, "c").split(".")[0])


def test_scrubs_the_bound_cookie_from_free_text() -> None:
    assert "secret-bound-value" not in scrub_secrets("Cookie: d=xoxd-abc; dbd=secret-bound-value")


def test_repr_of_a_device_bound_session_hides_secrets() -> None:
    key = generate_session_key()
    s = DeviceBoundSession(
        cookies=[BoundCookie(name="dbd", value="bound-secret-value-123")],
        session_id="1234567890",
        refresh_url=REFRESH_URL,
        private_key=key,
    )
    assert "bound-secret-value-123" not in repr(s)
    assert key["d"] not in repr(s)


def test_round_trips_the_auth_json_shape_shared_with_node() -> None:
    key = generate_session_key()
    s = DeviceBoundSession(
        cookies=[BoundCookie(name="dbd", value="v", expires_at=123)],
        session_id="1",
        refresh_url=REFRESH_URL,
        private_key=key,
    )
    as_json = s.to_json()
    assert as_json == {
        "sessionId": "1",
        "refreshUrl": REFRESH_URL,
        "privateKey": key,
        "cookies": [{"name": "dbd", "value": "v", "expiresAt": 123}],
    }
    assert DeviceBoundSession.from_json(as_json) == s
    assert DeviceBoundSession.from_json({"cookies": []}) is None


def test_imports_d_and_dbd_from_a_copied_curl_command() -> None:
    curl = f"curl 'https://your-workspace.slack.com/api/auth.test' -H 'cookie: b=1; d={COOKIE}; dbd=bound-123; x=2'"
    parsed = parse_curl_for_session(curl)
    assert parsed is not None and parsed.cookie_d == COOKIE
    assert parsed.device_bound_session == DeviceBoundSession(cookies=[BoundCookie(name="dbd", value="bound-123")])
    plain = parse_curl_for_session(f"curl 'https://x.slack.com/' -b 'd={COOKIE}'")
    assert plain is not None and plain.device_bound_session is None


# -- HTTP --------------------------------------------------------------------------------------


async def test_leaves_an_ordinary_session_unchanged(slack: FakeSlack, make_core: MakeCore) -> None:
    slack.on("auth.test", ok)
    core = core_for(make_core, slack)
    await core.initialize()
    assert not core.auth_manager.device_bound
    assert core.auth_manager.cookie_header() == f"d={COOKIE}"
    assert (await core.call_web_api("auth.test"))["ok"] is True


async def test_sends_the_bound_cookie_with_d(slack: FakeSlack, make_core: MakeCore) -> None:
    slack.on("auth.test", ok)
    core = core_for(make_core, slack, bound_session(slack))
    await core.initialize()
    assert core.auth_manager.cookie_header() == f"d={COOKIE}; dbd=dbd-value-0"
    assert (await core.call_web_api("auth.test"))["ok"] is True
    assert slack.binding is not None and slack.binding.refreshes == 0


async def test_renews_a_rejected_bound_cookie_and_replays(slack: FakeSlack, make_core: MakeCore) -> None:
    slack.on("auth.test", ok)
    core = core_for(make_core, slack, bound_session(slack))
    await core.initialize()
    seen = events(core)
    assert slack.binding is not None
    slack.binding.expires_at = now_ms() - 1  # Slack stopped accepting the cookie before the client expected

    assert (await core.call_web_api("auth.test"))["ok"] is True
    assert slack.binding.refreshes == 1
    # Standard DBSC: the challenge came from the refresh endpoint, not from a request without dbd.
    assert slack.binding.api_challenges == 0
    assert core.auth_manager.cookie_header() == f"d={COOKIE}; dbd=dbd-value-1"
    assert len(seen) == 1 and isinstance(seen[0], AuthRefreshed) and seen[0].trigger == "device_bound_session"


async def test_falls_back_to_a_challenge_from_auth_test_when_the_refresh_endpoint_gives_none(
    slack: FakeSlack, make_core: MakeCore
) -> None:
    slack.on("auth.test", ok)
    core = core_for(make_core, slack, bound_session(slack))
    await core.initialize()
    assert slack.binding is not None
    slack.binding.unproven_refresh = "400"
    slack.binding.expires_at = now_ms() - 1
    assert (await core.call_web_api("auth.test"))["ok"] is True
    assert slack.binding.refreshes == 1
    assert slack.binding.api_challenges == 1


async def test_signs_the_fresh_challenge_once_when_the_one_it_signed_was_stale(slack: FakeSlack) -> None:
    bound = bound_session(slack)
    async with httpx.AsyncClient(transport=slack.transport) as http:
        renewed = await refresh_session(http, "test-agent", bound, f"d={COOKIE}", "stale-challenge")
    assert renewed.cookies[0].value == "dbd-value-1"


async def test_collapses_concurrent_rejections_into_one_renewal(slack: FakeSlack, make_core: MakeCore) -> None:
    slack.on("auth.test", ok)
    core = core_for(make_core, slack, bound_session(slack))
    await core.initialize()
    assert slack.binding is not None
    slack.binding.expires_at = now_ms() - 1
    results = await asyncio.gather(*(core.call_web_api("auth.test") for _ in range(10)))
    assert all(r["ok"] is True for r in results)
    assert slack.binding.refreshes == 1


async def test_renews_an_expired_bound_cookie_before_the_first_request(slack: FakeSlack, make_core: MakeCore) -> None:
    slack.on("auth.test", ok)
    core = core_for(make_core, slack, bound_session(slack, ttl_ms=-1, client_expires_at=now_ms() - 1))
    await core.initialize()
    assert slack.binding is not None and slack.binding.refreshes == 1
    assert (await core.call_web_api("auth.test"))["ok"] is True


async def test_renews_the_bound_cookie_ahead_of_its_expiry(slack: FakeSlack, make_core: MakeCore) -> None:
    ttl_ms = int(BOUND_COOKIE_REFRESH_LEAD * 1000) + 1_100
    core = core_for(make_core, slack, bound_session(slack, ttl_ms=ttl_ms, client_expires_at=now_ms() + ttl_ms))
    await core.initialize()
    assert slack.binding is not None and slack.binding.refreshes == 0
    await until(lambda: slack.binding is not None and slack.binding.refreshes == 1, 3.0, "scheduled renewal")
    assert slack.binding is not None and slack.binding.api_challenges == 0
    exp = core.auth_manager.bound_cookie_expires_at
    assert exp is not None and exp > now_ms() + 1_000_000


async def test_auth_dead_when_slack_demands_a_binding_the_client_never_registered(
    slack: FakeSlack, make_core: MakeCore
) -> None:
    slack.on("auth.test", ok)
    core = core_for(make_core, slack)
    await core.initialize()
    seen = events(core)
    slack.bind(None)  # bound by a browser, whose key this client lacks
    err = await raises(core.call_web_api("auth.test"))
    assert err.code == "AUTH_DEAD"
    assert "gabriel auth login" in str(err)
    assert COOKIE not in str(err)
    assert len(seen) == 1 and isinstance(seen[0], AuthDead) and seen[0].reason == "device_bound_elsewhere"


async def test_auth_dead_once_an_imported_bound_cookie_expires(slack: FakeSlack, make_core: MakeCore) -> None:
    slack.on("auth.test", ok)
    name, value, expires_at = slack.bind(None)
    core = core_for(
        make_core, slack, DeviceBoundSession(cookies=[BoundCookie(name=name, value=value, expires_at=expires_at)])
    )
    await core.initialize()
    assert (await core.call_web_api("auth.test"))["ok"] is True
    seen = events(core)
    assert slack.binding is not None
    slack.binding.expires_at = now_ms() - 1
    assert (await raises(core.call_web_api("auth.test"))).code == "AUTH_DEAD"
    assert len(seen) == 1 and isinstance(seen[0], AuthDead) and seen[0].reason == "device_bound_session_expired"


async def test_auth_dead_when_the_renewal_is_refused(slack: FakeSlack, make_core: MakeCore) -> None:
    slack.on("auth.test", ok)
    core = core_for(make_core, slack, bound_session(slack, refresh_status=401))
    await core.initialize()
    seen = events(core)
    assert slack.binding is not None
    slack.binding.expires_at = now_ms() - 1
    assert (await raises(core.call_web_api("auth.test"))).code == "AUTH_DEAD"
    assert core.auth_manager.state == "AUTH_DEAD"
    assert len(seen) == 1 and isinstance(seen[0], AuthDead) and seen[0].reason == "device_bound_refresh_rejected"


async def test_keeps_the_session_alive_when_the_renewal_hits_a_server_error(
    slack: FakeSlack, make_core: MakeCore
) -> None:
    slack.on("auth.test", ok)
    core = core_for(make_core, slack, bound_session(slack, refresh_status=503))
    await core.initialize()
    assert slack.binding is not None
    slack.binding.expires_at = now_ms() - 1
    assert (await raises(core.call_web_api("auth.test"))).code == "SERVER_ERROR"
    assert core.auth_manager.state == "VALID"
    slack.binding.refresh_status = 200
    assert (await core.call_web_api("auth.test"))["ok"] is True


async def test_never_sends_credentials_to_an_untrusted_refresh_url(slack: FakeSlack, make_core: MakeCore) -> None:
    slack.on("auth.test", ok)
    bound = bound_session(slack)
    bound.refresh_url = "https://evil.example/dbsc/RefreshSession"
    core = core_for(make_core, slack, bound)
    await core.initialize()
    assert slack.binding is not None
    slack.binding.expires_at = now_ms() - 1
    assert (await raises(core.call_web_api("auth.test"))).code == "AUTH_DEAD"
    assert slack.binding.refreshes == 0


def test_refuses_a_malformed_device_bound_session_option(slack: FakeSlack, make_core: MakeCore) -> None:
    with pytest.raises(GabrielError, match="bound cookie"):
        core_for(make_core, slack, DeviceBoundSession(cookies=[]))


# -- WebSocket ---------------------------------------------------------------------------------


async def test_sends_the_bound_cookie_on_the_handshake(slack: FakeSlack, make_core: MakeCore) -> None:
    core = core_for(make_core, slack, bound_session(slack))
    await core.connect()
    await until(lambda: core.ws_state == "RESYNCING", 2.0, "hello")
    assert slack.socket.headers["Cookie"] == f"d={COOKIE}; dbd=dbd-value-0"


async def test_renews_the_bound_cookie_after_the_gateway_rejects_it(slack: FakeSlack, make_core: MakeCore) -> None:
    slack.on("auth.test", ok)
    core = core_for(make_core, slack, bound_session(slack))
    await core.initialize()
    assert slack.binding is not None
    slack.binding.expires_at = now_ms() - 1
    await core.connect()
    await until(lambda: core.ws_state == "RESYNCING", 3.0, "hello after renewal")
    assert slack.binding.refreshes == 1
    assert len(slack.sockets) == 2
    assert "dbd=dbd-value-1" in slack.socket.headers["Cookie"]


async def test_renews_a_bound_cookie_about_to_expire_before_opening_the_socket(
    slack: FakeSlack, make_core: MakeCore
) -> None:
    binding = bound_session(slack)
    core = core_for(make_core, slack, binding)
    await core.initialize()
    # The client believes the cookie expires within the refresh lead.
    core.auth_manager._binding.cookies[0].expires_at = now_ms() + 1_000  # type: ignore[union-attr]
    await core.connect()
    await until(lambda: core.ws_state == "RESYNCING", 3.0, "hello")
    assert slack.binding is not None and slack.binding.refreshes == 1
    assert len(slack.sockets) == 1


async def test_keeps_using_an_imported_bound_cookie_about_to_expire_until_slack_rejects_it(
    slack: FakeSlack, make_core: MakeCore
) -> None:
    name, value, _ = slack.bind(None)
    core = core_for(
        make_core,
        slack,
        DeviceBoundSession(cookies=[BoundCookie(name=name, value=value, expires_at=now_ms() + 60_000)]),
    )
    await core.connect()
    await until(lambda: core.ws_state == "RESYNCING", 2.0, "hello")
    assert core.auth_manager.state == "VALID"


async def test_stops_with_auth_dead_when_the_session_was_bound_by_a_browser(
    slack: FakeSlack, make_core: MakeCore
) -> None:
    slack.on("auth.test", ok)
    core = core_for(make_core, slack)
    await core.initialize()
    slack.bind(None)
    await core.connect()
    await until(lambda: core.ws_state == "AUTH_DEAD", 3.0, "AUTH_DEAD")


async def test_service_not_available_on_an_ordinary_session_is_an_outage(slack: FakeSlack, make_core: MakeCore) -> None:
    slack.on("auth.test", ok)
    slack.gateway_down = True
    states: list[str] = []
    core = core_for(make_core, slack)
    core.ws.on("state", lambda state, _prev: states.append(state))
    await core.connect()
    await until(lambda: "BACKOFF" in states, 3.0, "backoff")
    assert core.auth_manager.state == "VALID"
