#!/usr/bin/env node
import path from "node:path";
import { createInterface } from "node:readline";
import { exchangeCookie } from "../core/auth.js";
import { GabrielCore } from "../core/core.js";
import { isRefreshable } from "../core/dbsc.js";
import { DEFAULT_CLIENT_METADATA, DEFAULT_ENDPOINTS } from "../core/metadata.js";
import { signInWithBrowser } from "../core/sign-in.js";
import { GabrielError } from "../errors.js";
import { redactSecret } from "../util/redact.js";
import { extractFromDebugChrome } from "./browser-extract.js";
import { deleteSession, loadSessionCookie, parseCurlForSession, saveSession, sessionFile, type SessionCredentials } from "./session-store.js";

const HELP = `gabriel — credential helper for gabriel-slack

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
`;

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    process.stderr.write("Paste the cURL command, then press Ctrl-D:\n");
  }
  const chunks: string[] = [];
  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) chunks.push(line);
  return chunks.join("\n");
}

async function describeSession(creds: SessionCredentials): Promise<void> {
  const { teams } = await exchangeCookie({ fetch, metadata: { ...DEFAULT_CLIENT_METADATA }, endpoints: { ...DEFAULT_ENDPOINTS } }, creds.cookieD);
  process.stdout.write(`Session cookie ${redactSecret(creds.cookieD)} is signed in to ${teams.length} workspace(s):\n`);
  for (const t of teams) {
    process.stdout.write(`  - ${t.domain} (${t.id}) user=${t.userId} token=${redactSecret(t.token)}\n`);
  }
  const binding = creds.deviceBoundSession;
  if (binding) {
    const exp = Math.min(...binding.cookies.map((c) => c.expiresAt ?? Infinity));
    const left = Number.isFinite(exp) ? `, bound cookie ${exp > Date.now() ? `expires in ${Math.round((exp - Date.now()) / 60_000)} min` : "expired"}` : "";
    process.stdout.write(
      isRefreshable(binding)
        ? `Device-bound session: renewed automatically by the SDK${left}.\n`
        : `Device-bound session imported from a browser: works until the bound cookie expires${left}; then sign in again (\`gabriel auth login\`).\n`,
    );
  }
  // The cookie exchange does not check the device binding; a Web API call does.
  const workspace = creds.workspace ?? (teams.length === 1 ? teams[0]!.domain : undefined);
  if (!workspace) return;
  const core = new GabrielCore({ auth: { cookieD: creds.cookieD, workspace, ...(binding ? { deviceBoundSession: binding } : {}) } });
  try {
    await core.initialize();
    await core.auth.test();
    process.stdout.write(`Web API check (${workspace}): ok\n`);
  } catch (err) {
    process.stdout.write(`Web API check (${workspace}): failed — ${err instanceof GabrielError ? `${err.code}: ${err.message}` : String(err)}\n`);
  } finally {
    core.disconnect();
  }
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

export async function main(argv: string[]): Promise<number> {
  const [group, cmd, ...rest] = argv;
  if (group !== "auth" || !cmd || cmd === "help" || argv.includes("--help")) {
    process.stdout.write(HELP);
    return group === undefined || argv.includes("--help") || cmd === "help" ? 0 : 1;
  }
  switch (cmd) {
    case "parse-curl": {
      const parsed = parseCurlForSession(await readStdin());
      if (!parsed) {
        process.stderr.write("No `d=xoxd-…` cookie found in the input.\n");
        return 1;
      }
      const workspace = flag(rest, "--workspace");
      const creds = { ...parsed, ...(workspace ? { workspace } : {}) };
      await describeSession(creds);
      if (rest.includes("--save")) {
        const file = saveSession(creds);
        process.stdout.write(`Saved to ${file} (mode 0600).\n`);
      }
      return 0;
    }
    case "status": {
      const session = loadSessionCookie();
      if (!session) {
        process.stderr.write(`No session: set GABRIEL_COOKIE_D or run \`gabriel auth parse-curl --save\` (${sessionFile()}).\n`);
        return 1;
      }
      await describeSession(session);
      return 0;
    }
    case "logout": {
      if (!rest.includes("--yes")) {
        process.stderr.write(`This deletes ${sessionFile()}. Re-run with --yes to confirm.\n`);
        return 1;
      }
      process.stdout.write(deleteSession() ? "Saved session deleted.\n" : "No saved session.\n");
      return 0;
    }
    case "login": {
      const domain = rest.find((a) => !a.startsWith("--"));
      const chromePath = process.env.GABRIEL_CHROME_PATH;
      const chromeArgs = process.env.GABRIEL_CHROME_ARGS?.trim();
      const { cookieD, deviceBoundSession, deviceBinding } = await signInWithBrowser({
        ...(domain ? { workspace: domain } : {}),
        ...(chromePath ? { browserPath: path.resolve(chromePath) } : {}),
        ...(chromeArgs ? { browserArgs: chromeArgs.split(/\s+/) } : {}),
        ...(rest.includes("--no-device-binding") ? { deviceBinding: false } : {}),
        onStatus: (status) => {
          if (status === "opening") process.stderr.write("Opening a sign-in window — complete the Slack sign-in there; it closes automatically.\n");
        },
      });
      if (deviceBinding === "failed") process.stderr.write("Slack asked to bind the session to this device, but the registration failed; the session stays unbound.\n");
      const creds = { cookieD, ...(domain ? { workspace: domain } : {}), ...(deviceBoundSession ? { deviceBoundSession } : {}) };
      await describeSession(creds);
      const file = saveSession(creds);
      process.stdout.write(`Saved to ${file} (mode 0600).\n`);
      return 0;
    }
    case "extract": {
      const portArg = flag(rest, "--port");
      const extracted = await extractFromDebugChrome(portArg ? Number(portArg) : 9222);
      const domain = flag(rest, "--workspace");
      const creds = { ...extracted, ...(domain ? { workspace: domain } : {}) };
      await describeSession(creds);
      const file = saveSession(creds);
      process.stdout.write(`Saved to ${file} (mode 0600).\n`);
      return 0;
    }
    default:
      process.stdout.write(HELP);
      return 1;
  }
}

const isEntry = process.argv[1] !== undefined && /gabriel(\.js|\.ts)?$/.test(process.argv[1]);
if (isEntry) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      const msg = err instanceof GabrielError ? `${err.code}: ${err.message}` : String(err);
      process.stderr.write(`error: ${msg}\n`);
      process.exit(1);
    },
  );
}
