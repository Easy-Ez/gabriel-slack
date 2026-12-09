"""users.get_info / get_profile / get_manager (port of sdks/node/test/users.test.ts)."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any

import pytest

from gabriel import ProfileField, UserInfo, UserProfile, UserStatus, UserTimezone
from gabriel.client.client import GabrielClient
from gabriel.client.scope import ReadPolicy, ScopePolicy
from harness import TEAM, FakeSlack, make_client

Started = Callable[..., Awaitable[tuple[FakeSlack, GabrielClient]]]


@pytest.fixture
async def started() -> AsyncIterator[Started]:
    clients: list[GabrielClient] = []
    fakes: list[FakeSlack] = []

    async def factory(slack: FakeSlack | None = None) -> tuple[FakeSlack, GabrielClient]:
        fake = slack or FakeSlack()
        fakes.append(fake)
        client = make_client(fake)
        clients.append(client)
        await client.start()
        return fake, client

    yield factory
    for c in clients:
        try:
            await c.stop(drain=0.1)
        except Exception:
            pass
    for f in fakes:
        await f.aclose()


FIELD_DEFS = [
    {"id": "Xf0MANAGERID", "label": "Manager", "type": "user", "is_hidden": True, "field_name": "managerId"},
    {"id": "Xf0TEAMHIDDN", "label": "Team", "type": "text", "is_hidden": True, "field_name": "department"},
    {"id": "Xf0DEPARTMNT", "label": "Department*", "type": "options_list", "is_hidden": False},
    {"id": "Xf0TEAMSHOWN", "label": " team ", "type": "text", "is_hidden": False},
    {"id": "Xf0MANAGERTX", "label": "Manager", "type": "text", "is_hidden": False},
]


def with_profiles(slack: FakeSlack, fields: dict[str, dict[str, dict[str, str]]]) -> FakeSlack:
    slack.on("team.profile.get", lambda _f, _n: {"ok": True, "profile": {"fields": FIELD_DEFS, "sections": []}})
    slack.on("users.profile.get", lambda f, _n: {"ok": True, "profile": {"fields": fields.get(f.get("user", ""))}})
    return slack


def people(slack: FakeSlack, hits: list[str]) -> FakeSlack:
    def handler(_f: dict[str, str], _n: int) -> dict[str, Any]:
        items = [{"id": id, "name": id.lower()} for id in hits]
        return {"ok": True, "items": items, "pagination": {"page": 1, "page_count": 1, "total_count": len(hits)}}

    return slack.on("search.modules.people", handler)


# --------------------------------------------------------------------------- get_info


async def test_get_info_returns_cached_details_including_deactivation(started: Started) -> None:
    slack = FakeSlack()
    slack.users["U0CAROL0001"] = {
        "id": "U0CAROL0001",
        "name": "carol",
        "team_id": TEAM,
        "deleted": True,
        "real_name": "Carol Example",
        "tz": "Asia/Shanghai",
        "tz_label": "China Standard Time",
        "tz_offset": 28800,
        "is_admin": False,
        "is_owner": False,
        "is_primary_owner": True,
        "is_restricted": True,
        "is_ultra_restricted": False,
        "is_app_user": False,
        "profile": {
            "display_name": "",
            "first_name": "Carol",
            "last_name": "Example",
            "email": "carol@example.com",
            "title": "Engineer",
            "phone": "",
            "image_original": "https://avatars.slack-edge.test/original.png",
            "fields": None,
        },
    }
    _, client = await started(slack)

    info = await client.users.get_info("U0CAROL0001")
    assert info == UserInfo(
        id="U0CAROL0001",
        name="carol",
        handle="carol",
        display_name="Carol Example",
        real_name="Carol Example",
        first_name="Carol",
        last_name="Example",
        email="carol@example.com",
        title="Engineer",
        timezone=UserTimezone(id="Asia/Shanghai", label="China Standard Time", offset_seconds=28800),
        avatar_url="https://avatars.slack-edge.test/original.png",
        team_id=TEAM,
        status=UserStatus(emoji="", text="", expiration=0),
        is_bot=False,
        is_app_user=False,
        is_external=False,
        is_admin=False,
        is_owner=True,
        is_guest=True,
        is_deactivated=True,
    )
    assert info is not None
    assert info.to_dict()["isDeactivated"] is True
    assert info.to_dict()["timezone"] == {"id": "Asia/Shanghai", "label": "China Standard Time", "offsetSeconds": 28800}

    alice, unknown = await client.users.get_info(["U0ALICE0001", "U0NOBODY001"])
    assert alice is not None and alice.display_name == "Alice"
    assert alice.is_deactivated is False and alice.is_guest is False and alice.email is None
    assert unknown is None
    # resolve() keeps returning the lean UserRef.
    assert not hasattr(await client.users.resolve("U0CAROL0001"), "is_deactivated")


async def test_get_info_is_available_on_a_scoped_client(started: Started) -> None:
    _, client = await started()
    scoped = client.scope(ScopePolicy(read=ReadPolicy(channels=["C0GENERAL01"])))
    info = await scoped.users.get_info("U0BOB000001")
    assert info is not None and info.id == "U0BOB000001" and info.is_deactivated is False


# --------------------------------------------------------------------------- get_profile


async def test_get_profile_labels_fields_and_picks_team_and_department(started: Started) -> None:
    slack = with_profiles(
        FakeSlack(),
        {
            "U0ALICE0001": {
                "Xf0TEAMSHOWN": {"value": "Payments"},
                "Xf0TEAMHIDDN": {"value": "Platform"},
                "Xf0DEPARTMNT": {"value": "Engineering"},
                "Xf0UNKNOWN01": {"value": "orphan", "alt": "alt text"},
                "Xf0MANAGERTX": {"value": ""},
            }
        },
    )
    _, client = await started(slack)
    assert await client.users.get_profile("U0ALICE0001") == UserProfile(
        user_id="U0ALICE0001",
        fields=[
            ProfileField(id="Xf0TEAMHIDDN", label="Team", type="text", value="Platform", is_hidden=True),
            ProfileField(
                id="Xf0DEPARTMNT", label="Department*", type="options_list", value="Engineering", is_hidden=False
            ),
            ProfileField(id="Xf0TEAMSHOWN", label=" team ", type="text", value="Payments", is_hidden=False),
            ProfileField(id="Xf0UNKNOWN01", label="Xf0UNKNOWN01", type="text", value="orphan", alt="alt text"),
        ],
        team="Payments",
        department="Engineering",
    )


async def test_get_profile_caches_profiles_and_shares_field_definitions(started: Started) -> None:
    slack = with_profiles(FakeSlack(), {"U0ALICE0001": {"Xf0TEAMSHOWN": {"value": "Payments"}}, "U0BOB000001": {}})
    _, client = await started(slack)
    await asyncio.gather(client.users.get_profile("U0ALICE0001"), client.users.get_profile("U0BOB000001"))
    await client.users.get_profile("U0ALICE0001")
    assert len(slack.calls_to("team.profile.get")) == 1
    assert [c.fields["user"] for c in slack.calls_to("users.profile.get")] == ["U0ALICE0001", "U0BOB000001"]
    assert await client.users.get_profile("U0BOB000001") == UserProfile(user_id="U0BOB000001", fields=[])


async def test_get_profile_falls_back_to_field_ids_and_retries_definitions(started: Started) -> None:
    slack = FakeSlack()
    team_field = {"Xf0TEAMSHOWN": {"value": "Payments"}}
    slack.on("users.profile.get", lambda _f, _n: {"ok": True, "profile": {"fields": team_field}})
    defs_ok = {"ok": True, "profile": {"fields": FIELD_DEFS}}
    slack.on("team.profile.get", lambda _f, n: {"ok": False, "error": "ratelimited_custom"} if n == 1 else defs_ok)
    _, client = await started(slack)
    assert await client.users.get_profile("U0ALICE0001") == UserProfile(
        user_id="U0ALICE0001",
        fields=[ProfileField(id="Xf0TEAMSHOWN", label="Xf0TEAMSHOWN", type="text", value="Payments")],
    )
    bob = await client.users.get_profile("U0BOB000001")
    assert bob.team == "Payments"
    assert len(slack.calls_to("team.profile.get")) == 2


# --------------------------------------------------------------------------- get_manager


async def test_get_manager_resolves_a_user_field_without_searching(started: Started) -> None:
    slack = people(
        with_profiles(
            FakeSlack(),
            {
                "U0ALICE0001": {
                    "Xf0MANAGERID": {"value": "U0BOB000001"},
                    "Xf0MANAGERTX": {"value": "someone@example.com"},
                }
            },
        ),
        [],
    )
    _, client = await started(slack)
    manager = await client.users.get_manager("U0ALICE0001")
    assert manager is not None and manager.id == "U0BOB000001" and manager.display_name == "Bob"
    assert slack.calls_to("search.modules.people") == []


async def test_get_manager_resolves_an_email_matching_exactly_one_hit(started: Started) -> None:
    slack = FakeSlack()
    slack.users["U0BOB000001"] = {
        "id": "U0BOB000001",
        "name": "bob",
        "team_id": TEAM,
        "profile": {"display_name": "Bob", "email": "Bob@example.com"},
    }
    slack.users["U0BOBBY0001"] = {
        "id": "U0BOBBY0001",
        "name": "bobby",
        "team_id": TEAM,
        "profile": {"display_name": "Bobby", "email": "bobby@example.com"},
    }
    with_profiles(slack, {"U0ALICE0001": {"Xf0MANAGERTX": {"value": "bob@example.com"}}})
    people(slack, ["U0BOBBY0001", "U0BOB000001"])
    _, client = await started(slack)
    manager = await client.users.get_manager("U0ALICE0001")
    assert manager is not None and manager.id == "U0BOB000001" and manager.email == "Bob@example.com"
    assert slack.calls_to("search.modules.people")[0].fields["query"] == "bob@example.com"


async def test_get_manager_returns_none_unless_exactly_one_email_match(started: Started) -> None:
    slack = FakeSlack()
    for id in ("U0BOB000001", "U0BOB000002"):
        slack.users[id] = {"id": id, "name": id.lower(), "team_id": TEAM, "profile": {"email": "bob@example.com"}}
    people(
        with_profiles(
            slack,
            {
                "U0ALICE0001": {"Xf0MANAGERTX": {"value": "bob@example.com"}},
                "U0SELF00001": {"Xf0MANAGERTX": {"value": "nobody@example.com"}},
            },
        ),
        ["U0BOB000001", "U0BOB000002"],
    )
    _, client = await started(slack)
    assert await client.users.get_manager("U0ALICE0001") is None
    assert await client.users.get_manager("U0SELF00001") is None


async def test_get_manager_accepts_mentions_and_id_shaped_text_but_not_names(started: Started) -> None:
    slack = people(
        with_profiles(
            FakeSlack(),
            {
                "U0ALICE0001": {"Xf0MANAGERTX": {"value": "<@U0BOB000001|bob>"}},
                "U0BOB000001": {"Xf0MANAGERTX": {"value": "U0ALICE0001, U0SELF00001"}},
                "U0SELF00001": {"Xf0MANAGERTX": {"value": "WANG"}},
            },
        ),
        [],
    )
    _, client = await started(slack)
    bob = await client.users.get_manager("U0ALICE0001")
    assert bob is not None and bob.id == "U0BOB000001"
    alice = await client.users.get_manager("U0BOB000001")
    assert alice is not None and alice.id == "U0ALICE0001"
    edge_before = len(slack.edge_calls)
    assert await client.users.get_manager("U0SELF00001") is None
    assert len(slack.edge_calls) == edge_before
    assert slack.calls_to("search.modules.people") == []


async def test_get_manager_returns_none_without_a_manager_field(started: Started) -> None:
    _, client = await started(with_profiles(FakeSlack(), {}))
    assert await client.users.get_manager("U0ALICE0001") is None
