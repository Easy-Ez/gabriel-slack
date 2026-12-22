import { afterEach, describe, expect, it } from "vitest";
import type { GabrielClient } from "../src/client/client.js";
import { FakeSlack, SELF, makeClient, messageFrame, until } from "./harness.js";

let clients: GabrielClient[] = [];
afterEach(async () => {
  for (const c of clients) await c.stop({ drainMs: 100 }).catch(() => {});
  clients = [];
});

async function started(slack = new FakeSlack(), extra: Parameters<typeof makeClient>[1] = {}) {
  const client = makeClient(slack, extra);
  clients.push(client);
  await client.start();
  return { slack, client };
}

const reads = (slack: FakeSlack) => slack.calls.filter((c) => c.method === "usergroups.list").length;
const noPreload = { hydration: { preloadUsergroups: false } };
const ONCALL = { id: "S0ONCALL001", handle: "oncall", name: "On-call", date_delete: 0, users: [SELF] };
const DESIGN = { id: "S0DESIGN001", handle: "design", date_delete: 0 };

describe("usergroups.list", () => {
  it("answers from the preload without a request and returns copies", async () => {
    const slack = new FakeSlack();
    slack.on("usergroups.list", () => ({
      ok: true,
      usergroups: [ONCALL, DESIGN, { id: "S0RETIRED01", handle: "retired", date_delete: 1_700_000_000 }, { id: "S0NOHANDLE1", handle: "" }],
    }));
    const { client } = await started(slack);
    const groups = await client.usergroups.list();
    expect(groups).toEqual([
      { id: "S0ONCALL001", handle: "oncall", name: "On-call", isMember: true },
      { id: "S0DESIGN001", handle: "design" },
    ]);
    groups[0]!.handle = "changed";
    expect((await client.usergroups.list())[0]!.handle).toBe("oncall");
    expect(reads(slack)).toBe(1);
  });

  it("shares one read between concurrent calls when the preload is off", async () => {
    const { slack, client } = await started(new FakeSlack(), noPreload);
    expect(reads(slack)).toBe(0);
    const [a, b] = await Promise.all([client.usergroups.list(), client.usergroups.list()]);
    expect(a).toEqual([{ id: "S0ONCALL001", handle: "oncall", isMember: true }]);
    expect(b).toEqual(a);
    expect(reads(slack)).toBe(1);
  });

  it("fails when the list cannot be read and tries again on the next call", async () => {
    const slack = new FakeSlack();
    let broken = true;
    slack.on("usergroups.list", () => (broken ? { ok: false, error: "missing_scope" } : { ok: true, usergroups: [ONCALL] }));
    const { client } = await started(slack); // the failed preload does not fail start()
    await expect(client.usergroups.list()).rejects.toMatchObject({ name: "GabrielError" });
    broken = false;
    expect(await client.usergroups.list()).toHaveLength(1);
  });

  it("does not take groups known from single events for the whole list", async () => {
    const slack = new FakeSlack();
    slack.on("usergroups.list", () => ({ ok: true, usergroups: [ONCALL, DESIGN] }));
    const { client } = await started(slack, noPreload);
    slack.socket.deliver({ type: "subteam_updated", subteam: DESIGN });
    expect((await client.usergroups.list()).map((g) => g.handle).sort()).toEqual(["design", "oncall"]);
    expect(reads(slack)).toBe(1);
  });

  it("follows created, renamed, disabled and re-enabled groups and my membership", async () => {
    const { slack, client } = await started();
    const handles = async () => (await client.usergroups.list()).map((g) => g.handle);
    slack.socket.deliver({ type: "subteam_created", subteam: DESIGN });
    expect(await handles()).toEqual(["oncall", "design"]);
    slack.socket.deliver({ type: "subteam_updated", subteam: { ...DESIGN, handle: "designers" } });
    expect(await handles()).toEqual(["oncall", "designers"]);
    slack.socket.deliver({ type: "subteam_self_removed", subteam_id: "S0ONCALL001" });
    expect((await client.usergroups.list())[0]!.isMember).toBe(false);

    slack.socket.deliver({ type: "subteam_updated", subteam: { ...ONCALL, date_delete: 1_700_000_000 } });
    expect(await handles()).toEqual(["designers"]);
    const rendered: string[] = [];
    client.on("message.created", (e) => void rendered.push(e.markdown));
    slack.socket.deliver(messageFrame({ text: "<!subteam^S0ONCALL001> look" }));
    await until(() => rendered.length === 1);
    expect(rendered[0]).toBe("@oncall look");

    slack.socket.deliver({ type: "subteam_updated", subteam: ONCALL });
    expect(await handles()).toEqual(["oncall", "designers"]);
    expect(reads(slack)).toBe(1);
  });

  it("keeps what an event said while the list was being read", async () => {
    const slack = new FakeSlack();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    slack.on("usergroups.list", async () => {
      await gate;
      return { ok: true, usergroups: [ONCALL, DESIGN] };
    });
    const { client } = await started(slack, noPreload);
    const pending = client.usergroups.list();
    await until(() => reads(slack) === 1);
    slack.socket.deliver({ type: "subteam_updated", subteam: { ...DESIGN, handle: "designers" } });
    slack.socket.deliver({ type: "subteam_self_removed", subteam_id: "S0ONCALL001" });
    release();
    expect(await pending).toEqual([
      { id: "S0DESIGN001", handle: "designers" },
      { id: "S0ONCALL001", handle: "oncall", name: "On-call", isMember: false },
    ]);
  });

  it("reads the list again after a cold reconnect", async () => {
    const slack = new FakeSlack();
    slack.on("usergroups.list", (_f, n) => ({ ok: true, usergroups: n === 1 ? [ONCALL, DESIGN] : [{ ...ONCALL, handle: "on-call" }] }));
    const { client } = await started(slack);
    const ready: unknown[] = [];
    client.on("connection.ready", (e) => void ready.push(e));
    slack.socket.serverClose(1006); // no frt ticket → cold reconnect
    await until(() => slack.sockets.length === 2 && client.health().status === "healthy");
    expect((await client.usergroups.list()).map((g) => g.handle)).toEqual(["on-call"]);
    expect(reads(slack)).toBe(2);
  });

  it("is readable from every scoped view", async () => {
    const { client } = await started();
    const agent = client.scope({ read: { channels: [], allowSearch: false }, write: { allowedActions: [] } });
    expect((await agent.usergroups.list()).map((g) => g.id)).toEqual(["S0ONCALL001"]);
  });
});
