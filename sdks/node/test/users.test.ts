import { afterEach, describe, expect, it } from "vitest";
import type { GabrielClient } from "../src/client/client.js";
import { FakeSlack, TEAM, makeClient } from "./harness.js";

let clients: GabrielClient[] = [];
afterEach(async () => {
  for (const c of clients) await c.stop({ drainMs: 100 }).catch(() => {});
  clients = [];
});

async function started(slack = new FakeSlack()) {
  const client = makeClient(slack);
  clients.push(client);
  await client.start();
  return { slack, client };
}

const FIELD_DEFS = [
  { id: "Xf0MANAGERID", label: "Manager", type: "user", is_hidden: true, field_name: "managerId" },
  { id: "Xf0TEAMHIDDN", label: "Team", type: "text", is_hidden: true, field_name: "department" },
  { id: "Xf0DEPARTMNT", label: "Department*", type: "options_list", is_hidden: false },
  { id: "Xf0TEAMSHOWN", label: " team ", type: "text", is_hidden: false },
  { id: "Xf0MANAGERTX", label: "Manager", type: "text", is_hidden: false },
];

function withProfiles(slack: FakeSlack, fields: Record<string, Record<string, { value: string; alt?: string }>>) {
  slack.on("team.profile.get", () => ({ ok: true, profile: { fields: FIELD_DEFS, sections: [] } }));
  slack.on("users.profile.get", (f) => ({ ok: true, profile: { fields: fields[f.user ?? ""] ?? null } }));
  return slack;
}

describe("users.getInfo", () => {
  it("returns the cached users/info details, including deactivation", async () => {
    const slack = new FakeSlack();
    slack.users.set("U0CAROL0001", {
      id: "U0CAROL0001",
      name: "carol",
      team_id: TEAM,
      deleted: true,
      real_name: "Carol Example",
      tz: "Asia/Shanghai",
      tz_label: "China Standard Time",
      tz_offset: 28800,
      is_admin: false,
      is_owner: false,
      is_primary_owner: true,
      is_restricted: true,
      is_ultra_restricted: false,
      is_app_user: false,
      profile: {
        display_name: "",
        first_name: "Carol",
        last_name: "Example",
        email: "carol@example.com",
        title: "Engineer",
        phone: "",
        image_original: "https://avatars.slack-edge.test/original.png",
        fields: null,
      },
    });
    const { client } = await started(slack);

    expect(await client.users.getInfo("U0CAROL0001")).toEqual({
      id: "U0CAROL0001",
      name: "carol",
      handle: "carol",
      displayName: "Carol Example",
      realName: "Carol Example",
      firstName: "Carol",
      lastName: "Example",
      email: "carol@example.com",
      title: "Engineer",
      timezone: { id: "Asia/Shanghai", label: "China Standard Time", offsetSeconds: 28800 },
      avatarUrl: "https://avatars.slack-edge.test/original.png",
      teamId: TEAM,
      status: { emoji: "", text: "", expiration: 0 },
      isBot: false,
      isAppUser: false,
      isExternal: false,
      isAdmin: false,
      isOwner: true,
      isGuest: true,
      isDeactivated: true,
    });
    const [alice, unknown] = await client.users.getInfo(["U0ALICE0001", "U0NOBODY001"]);
    expect(alice).toMatchObject({ id: "U0ALICE0001", displayName: "Alice", isDeactivated: false, isGuest: false });
    expect(alice).not.toHaveProperty("email");
    expect(unknown).toBeNull();
    // resolve() keeps returning the lean UserRef.
    expect(await client.users.resolve("U0CAROL0001")).not.toHaveProperty("isDeactivated");
  });

  it("is available on a scoped client", async () => {
    const { client } = await started();
    const scoped = client.scope({ read: { channels: ["C0GENERAL01"] } });
    expect(await scoped.users.getInfo("U0BOB000001")).toMatchObject({ id: "U0BOB000001", isDeactivated: false });
  });
});

describe("users.getProfile", () => {
  it("labels custom fields and picks team and department, visible fields first", async () => {
    const slack = withProfiles(new FakeSlack(), {
      U0ALICE0001: {
        Xf0TEAMSHOWN: { value: "Payments" },
        Xf0TEAMHIDDN: { value: "Platform" },
        Xf0DEPARTMNT: { value: "Engineering" },
        Xf0UNKNOWN01: { value: "orphan", alt: "alt text" },
        Xf0MANAGERTX: { value: "" },
      },
    });
    const { client } = await started(slack);

    const profile = await client.users.getProfile("U0ALICE0001");
    expect(profile).toEqual({
      userId: "U0ALICE0001",
      fields: [
        { id: "Xf0TEAMHIDDN", label: "Team", type: "text", value: "Platform", isHidden: true },
        { id: "Xf0DEPARTMNT", label: "Department*", type: "options_list", value: "Engineering", isHidden: false },
        { id: "Xf0TEAMSHOWN", label: " team ", type: "text", value: "Payments", isHidden: false },
        { id: "Xf0UNKNOWN01", label: "Xf0UNKNOWN01", type: "text", value: "orphan", alt: "alt text" },
      ],
      team: "Payments",
      department: "Engineering",
    });
  });

  it("caches profiles and shares the field definitions", async () => {
    const slack = withProfiles(new FakeSlack(), { U0ALICE0001: { Xf0TEAMSHOWN: { value: "Payments" } }, U0BOB000001: {} });
    const { client } = await started(slack);
    await Promise.all([client.users.getProfile("U0ALICE0001"), client.users.getProfile("U0BOB000001")]);
    await client.users.getProfile("U0ALICE0001");
    expect(slack.callsTo("team.profile.get")).toHaveLength(1);
    expect(slack.callsTo("users.profile.get").map((c) => c.fields.user)).toEqual(["U0ALICE0001", "U0BOB000001"]);
    expect(await client.users.getProfile("U0BOB000001")).toEqual({ userId: "U0BOB000001", fields: [] });
  });

  it("falls back to field IDs when the definitions are unavailable, and retries them later", async () => {
    const slack = new FakeSlack();
    slack.on("users.profile.get", () => ({ ok: true, profile: { fields: { Xf0TEAMSHOWN: { value: "Payments" } } } }));
    slack.on("team.profile.get", (_f, n) => (n === 1 ? { ok: false, error: "ratelimited_custom" } : { ok: true, profile: { fields: FIELD_DEFS } }));
    const { client } = await started(slack);
    expect(await client.users.getProfile("U0ALICE0001")).toEqual({
      userId: "U0ALICE0001",
      fields: [{ id: "Xf0TEAMSHOWN", label: "Xf0TEAMSHOWN", type: "text", value: "Payments" }],
    });
    expect(await client.users.getProfile("U0BOB000001")).toMatchObject({ team: "Payments" });
    expect(slack.callsTo("team.profile.get")).toHaveLength(2);
  });
});

describe("users.getManager", () => {
  const people = (slack: FakeSlack, hits: string[]) =>
    slack.on("search.modules.people", () => ({ ok: true, items: hits.map((id) => ({ id, name: id.toLowerCase() })), pagination: { page: 1, page_count: 1, total_count: hits.length } }));

  it("resolves a user-type manager field without searching", async () => {
    const slack = people(withProfiles(new FakeSlack(), { U0ALICE0001: { Xf0MANAGERID: { value: "U0BOB000001" }, Xf0MANAGERTX: { value: "someone@example.com" } } }), []);
    const { client } = await started(slack);
    expect(await client.users.getManager("U0ALICE0001")).toMatchObject({ id: "U0BOB000001", displayName: "Bob", isDeactivated: false });
    expect(slack.callsTo("search.modules.people")).toHaveLength(0);
  });

  it("resolves an email through people search when exactly one hit has that email", async () => {
    const slack = new FakeSlack();
    slack.users.set("U0BOB000001", { id: "U0BOB000001", name: "bob", team_id: TEAM, profile: { display_name: "Bob", email: "Bob@example.com" } });
    slack.users.set("U0BOBBY0001", { id: "U0BOBBY0001", name: "bobby", team_id: TEAM, profile: { display_name: "Bobby", email: "bobby@example.com" } });
    people(withProfiles(slack, { U0ALICE0001: { Xf0MANAGERTX: { value: "bob@example.com" } } }), ["U0BOBBY0001", "U0BOB000001"]);
    const { client } = await started(slack);
    expect(await client.users.getManager("U0ALICE0001")).toMatchObject({ id: "U0BOB000001", email: "Bob@example.com" });
    expect(slack.callsTo("search.modules.people")[0]!.fields.query).toBe("bob@example.com");
  });

  it("returns null when the email does not match exactly one user", async () => {
    const slack = new FakeSlack();
    slack.users.set("U0BOB000001", { id: "U0BOB000001", name: "bob", team_id: TEAM, profile: { email: "bob@example.com" } });
    slack.users.set("U0BOB000002", { id: "U0BOB000002", name: "bob2", team_id: TEAM, profile: { email: "bob@example.com" } });
    people(withProfiles(slack, { U0ALICE0001: { Xf0MANAGERTX: { value: "bob@example.com" } }, U0SELF00001: { Xf0MANAGERTX: { value: "nobody@example.com" } } }), ["U0BOB000001", "U0BOB000002"]);
    const { client } = await started(slack);
    expect(await client.users.getManager("U0ALICE0001")).toBeNull();
    expect(await client.users.getManager("U0SELF00001")).toBeNull();
  });

  it("accepts mentions and ID-shaped text but not plain names", async () => {
    const slack = people(
      withProfiles(new FakeSlack(), {
        U0ALICE0001: { Xf0MANAGERTX: { value: "<@U0BOB000001|bob>" } },
        U0BOB000001: { Xf0MANAGERTX: { value: "U0ALICE0001, U0SELF00001" } },
        U0SELF00001: { Xf0MANAGERTX: { value: "WANG" } },
      }),
      [],
    );
    const { client } = await started(slack);
    expect(await client.users.getManager("U0ALICE0001")).toMatchObject({ id: "U0BOB000001" });
    expect(await client.users.getManager("U0BOB000001")).toMatchObject({ id: "U0ALICE0001" });
    const edgeBefore = slack.edgeCalls.length;
    expect(await client.users.getManager("U0SELF00001")).toBeNull();
    expect(slack.edgeCalls.length).toBe(edgeBefore);
    expect(slack.callsTo("search.modules.people")).toHaveLength(0);
  });

  it("returns null without a manager field", async () => {
    const { client } = await started(withProfiles(new FakeSlack(), {}));
    expect(await client.users.getManager("U0ALICE0001")).toBeNull();
  });
});
