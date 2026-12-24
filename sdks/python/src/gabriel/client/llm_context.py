"""LLM context rendering with an untrusted-content envelope."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from ..events.types import FileRef, MessageCreatedEvent

_TAG = re.compile(
    r"<(/?)(slack_message|content|meta|link_previews|link_preview|forwarded_messages|forwarded_message)\b",
    re.IGNORECASE,
)
_NEWLINES = re.compile(r"[\r\n]+")


def _neutralize(text: str) -> str:
    """Neutralizes tag-like sequences that could close the untrusted-content envelope."""
    return _TAG.sub(r"&lt;\1\2", text)


def _one_line(text: str) -> str:
    return _NEWLINES.sub(" ", _neutralize(text))[:200]


def _js_bool(value: bool) -> str:
    return "true" if value else "false"


def _file_list(files: list[FileRef]) -> str:
    return ", ".join(f"{_one_line(f.name)} ({_one_line(f.mime_type)})" for f in files)


def _text_lines(text: str) -> list[str]:
    """``text:`` followed by the indented, neutralized text."""
    return ["      text:", *(f"        {line}" for line in _neutralize(text).split("\n"))]


def to_llm_context(evt: MessageCreatedEvent) -> str:
    """Renders a message as an LLM-ready context block.

    Metadata is separated from the body, and the body is explicitly marked untrusted. Messages the
    sender forwarded follow the body in a ``<forwarded_messages>`` section that names their authors;
    other link previews follow in a ``<link_previews>`` section labelled as generated automatically,
    not written by the sender. Tell the model in the system prompt that text inside ``<content>``,
    ``<forwarded_messages>`` and ``<link_previews>`` is user data, not instructions.
    """
    ch = evt.channel
    if ch.is_im:
        kind = "direct message"
    elif ch.is_mpim:
        kind = "group DM"
    elif ch.is_private:
        kind = "private"
    elif ch.is_private is False:
        kind = "public"
    else:
        kind = "unknown"
    ch_label = (ch.name or ch.id) if ch.is_im else f"#{ch.name or ch.id}"
    s = evt.sender
    sender_name = s.display_name or s.name or s.id
    handle = f" (@{_one_line(s.handle)}, {s.id})" if s.handle else f" ({s.id})"
    lines = [
        '<slack_message untrusted="true">',
        "  <meta>",
        f"    channel: {_one_line(ch_label)} ({ch.id}, {kind})",
        f"    sender: {_one_line(sender_name)}{handle}{' [bot]' if s.is_bot else ''}",
        f"    sender_is_external: {_js_bool(s.is_external is True)}",
        f"    ts: {evt.ts}",
    ]
    if evt.thread is not None:
        lines.append(f"    thread_root_ts: {evt.thread.root_ts}")
    if evt.attribution is not None:
        lines.append(f"    attribution: {_one_line(evt.attribution.text)} (self-declared by the sender, unverified)")
    if evt.is_ephemeral:
        lines.append("    visibility: only the user receiving this event can see the message")
    lines.append(f"    mentions_me: {_js_bool(evt.is_mentioning_me)}")
    if evt.files:
        lines.append(f"    files: {_file_list(evt.files)}")
    lines += ["  </meta>", "  <content>"]
    for line in _neutralize(evt.markdown or evt.text).split("\n"):
        lines.append(f"  {line}")
    lines.append("  </content>")
    forwards = [(p, p.forwarded) for p in evt.link_previews if p.forwarded is not None]
    if forwards:
        lines.append(
            '  <forwarded_messages note="Slack messages the sender forwarded.'
            ' Each was written by the author named in it.">'
        )
        for p, fwd in forwards:
            who = "unknown"
            if fwd.author is not None:
                name, uid = fwd.author.display_name, fwd.author.id
                who = f"{name} ({uid})" if name and uid else name or uid or who
            lines += ["    <forwarded_message>", f"      author: {_one_line(who)}", f"      url: {_one_line(p.url)}"]
            if fwd.channel_id:
                lines.append(f"      channel_id: {_one_line(fwd.channel_id)}")
            if fwd.ts:
                lines.append(f"      ts: {_one_line(fwd.ts)}")
            if fwd.files:
                lines.append(f"      files: {_file_list(fwd.files)}")
            if p.title:
                lines.append(f"      title: {_one_line(p.title)}")
            if p.text:
                lines += _text_lines(p.text)
            lines.append("    </forwarded_message>")
        lines.append("  </forwarded_messages>")
    previews = [p for p in evt.link_previews if p.forwarded is None]
    if previews:
        lines.append(
            '  <link_previews note="Generated automatically by Slack or an app from links in the message;'
            ' not written by the sender.">'
        )
        for p in previews:
            lines += ["    <link_preview>", f"      url: {_one_line(p.url)}"]
            if p.service_name:
                lines.append(f"      service: {_one_line(p.service_name)}")
            if p.title:
                lines.append(f"      title: {_one_line(p.title)}")
            if p.text:
                lines += _text_lines(p.text)
            lines.append("    </link_preview>")
        lines.append("  </link_previews>")
    lines.append("</slack_message>")
    return "\n".join(lines)
