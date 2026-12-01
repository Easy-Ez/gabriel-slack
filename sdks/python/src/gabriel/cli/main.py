"""``gabriel`` — credential helper for gabriel-slack (``python -m gabriel``)."""

from __future__ import annotations

import asyncio
import math
import os
import sys
import time
from collections.abc import Sequence

import httpx

from ..core.auth import AuthDeps, AuthOptions, exchange_cookie
from ..core.core import GabrielCore
from ..core.dbsc import DeviceBoundSession, is_refreshable
from ..core.metadata import DEFAULT_CLIENT_METADATA, DEFAULT_ENDPOINTS
from ..core.sign_in import SignInStatus, sign_in_with_browser
from ..errors import GabrielError
from ..util.redact import redact_secret
from .session_store import (
    SessionCookie,
    delete_session,
    load_session_cookie,
    parse_curl_for_session,
    save_session,
    session_file,
)

HELP = """gabriel — credential helper for gabriel-slack

Usage:
  gabriel auth login [domain] [--no-device-binding]
      Open a dedicated Chrome window on the workspace sign-in page; after you sign in,
      the session cookie is verified and saved (0600). Nothing secret is printed.
      When Slack asks to bind the session to the device, the SDK registers its own key
      and renews the bound cookie itself (--no-device-binding leaves it unbound).
      GABRIEL_CHROME_PATH picks the browser; GABRIEL_CHROME_ARGS adds launch flags
      (e.g. --proxy-server=http://proxy.example:8080).
  gabriel auth parse-curl [--save] [--workspace <domain>]
      Read a browser "Copy as cURL" request (any *.slack.com request) from stdin,
      extract the session cookie, verify it, and optionally save it (0600).
  gabriel auth extract [--port <n>] [--workspace <domain>]
      Read the session cookie from a Chrome you started with --remote-debugging-port
      (default 9222) and signed in to Slack, verify it, and save it (0600).
  gabriel auth status
      Verify the session from GABRIEL_COOKIE_D or the saved session and list workspaces.
  gabriel auth logout --yes
      Delete the saved session file.

Credentials are never printed; only prefixes and lengths are shown.
"""


def _read_stdin() -> str:
    if sys.stdin.isatty():
        print("Paste the cURL command, then press Ctrl-D:", file=sys.stderr)
    return sys.stdin.read()


def _describe_binding(binding: DeviceBoundSession) -> str:
    exp = min((c.expires_at for c in binding.cookies if c.expires_at is not None), default=None)
    left = ""
    if exp is not None:
        now = time.time() * 1000
        left = (
            f", bound cookie expires in {math.floor((exp - now) / 60_000 + 0.5)} min"
            if exp > now
            else ", bound cookie expired"
        )
    if is_refreshable(binding):
        return f"Device-bound session: renewed automatically by the SDK{left}."
    return (
        f"Device-bound session imported from a browser: works until the bound cookie expires{left}; "
        "then sign in again (`gabriel auth login`)."
    )


async def _describe_session(creds: SessionCookie) -> None:
    async with httpx.AsyncClient() as http:
        deps = AuthDeps(http_client=http, metadata=DEFAULT_CLIENT_METADATA, endpoints=DEFAULT_ENDPOINTS)
        result = await exchange_cookie(deps, creds.cookie_d)
        print(f"Session cookie {redact_secret(creds.cookie_d)} is signed in to {len(result.teams)} workspace(s):")
        for t in result.teams:
            print(f"  - {t.domain} ({t.id}) user={t.user_id} token={redact_secret(t.token)}")
        binding = creds.device_bound_session
        if binding is not None:
            print(_describe_binding(binding))
        # The cookie exchange does not check the device binding; a Web API call does.
        workspace = creds.workspace or (result.teams[0].domain if len(result.teams) == 1 else None)
        if not workspace:
            return
        core = GabrielCore(
            auth=AuthOptions(cookie_d=creds.cookie_d, workspace=workspace, device_bound_session=binding),
            http_client=http,
        )
        try:
            await core.initialize()
            await core.auth.test()
            print(f"Web API check ({workspace}): ok")
        except GabrielError as err:
            print(f"Web API check ({workspace}): failed — {err.code}: {err}")
        finally:
            await core.close()


def _chrome_path() -> str | None:
    explicit = os.environ.get("GABRIEL_CHROME_PATH")
    return os.path.abspath(explicit) if explicit else None


def _flag(args: Sequence[str], name: str) -> str | None:
    if name in args:
        i = list(args).index(name)
        return args[i + 1] if i + 1 < len(args) else None
    return None


async def run(argv: Sequence[str]) -> int:
    group = argv[0] if argv else None
    cmd = argv[1] if len(argv) > 1 else None
    rest = list(argv[2:])
    if group != "auth" or not cmd or cmd == "help" or "--help" in argv:
        print(HELP, end="")
        return 0 if group is None or "--help" in argv or cmd == "help" else 1
    if cmd == "parse-curl":
        parsed = parse_curl_for_session(_read_stdin())
        if parsed is None:
            print("No `d=xoxd-…` cookie found in the input.", file=sys.stderr)
            return 1
        parsed.workspace = _flag(rest, "--workspace")
        await _describe_session(parsed)
        if "--save" in rest:
            file = save_session(parsed.cookie_d, parsed.workspace, parsed.device_bound_session)
            print(f"Saved to {file} (mode 0600).")
        return 0
    if cmd == "status":
        session = load_session_cookie()
        if session is None:
            print(
                f"No session: set GABRIEL_COOKIE_D or run `gabriel auth parse-curl --save` ({session_file()}).",
                file=sys.stderr,
            )
            return 1
        await _describe_session(session)
        return 0
    if cmd == "logout":
        if "--yes" not in rest:
            print(f"This deletes {session_file()}. Re-run with --yes to confirm.", file=sys.stderr)
            return 1
        print("Saved session deleted." if delete_session() else "No saved session.")
        return 0
    if cmd == "login":
        domain = next((a for a in rest if not a.startswith("--")), None)

        def on_status(status: SignInStatus) -> None:
            if status == "opening":
                print(
                    "Opening a sign-in window — complete the Slack sign-in there; it closes automatically.",
                    file=sys.stderr,
                )

        chrome_args = (os.environ.get("GABRIEL_CHROME_ARGS") or "").split()
        result = await sign_in_with_browser(
            workspace=domain,
            browser_path=_chrome_path(),
            browser_args=chrome_args or None,
            on_status=on_status,
            device_binding="--no-device-binding" not in rest,
        )
        if result.device_binding == "failed":
            print(
                "Slack asked to bind the session to this device, but the registration failed; the session stays "
                "unbound.",
                file=sys.stderr,
            )
        creds = SessionCookie(
            cookie_d=result.cookie_d, workspace=domain, device_bound_session=result.device_bound_session
        )
        await _describe_session(creds)
        file = save_session(creds.cookie_d, domain, creds.device_bound_session)
        print(f"Saved to {file} (mode 0600).")
        return 0
    if cmd == "extract":
        from .browser import extract_from_debug_chrome

        port_arg = _flag(rest, "--port")
        try:
            port = int(port_arg) if port_arg else 9222
        except ValueError:
            raise GabrielError("INVALID_ARGUMENT", "debug port must be 1–65535") from None
        extracted = await extract_from_debug_chrome(port)
        extracted.workspace = _flag(rest, "--workspace")
        await _describe_session(extracted)
        file = save_session(extracted.cookie_d, extracted.workspace, extracted.device_bound_session)
        print(f"Saved to {file} (mode 0600).")
        return 0
    print(HELP, end="")
    return 1


def main(argv: Sequence[str] | None = None) -> int:
    try:
        return asyncio.run(run(list(sys.argv[1:] if argv is None else argv)))
    except GabrielError as err:
        print(f"error: {err.code}: {err}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
