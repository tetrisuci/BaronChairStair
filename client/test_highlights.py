"""
`/highlights` given a file somebody made, rather than one TETR.IO exported.

    .venv/bin/python -m unittest discover -s client   # the discord.py half skips without it

A replay is an upload from any member, so everything in it is theirs to choose:
the frame numbers the engine is driven by, the player names the bot prints, and
how much of either there is. Three layers are covered, each on its own terms —
the bridge refusing a replay it could never finish, the client giving up on a
bridge that hangs all the same, and the bot bounding what it reads and posts.

The last layer imports `discord_bot.py`, which the other suites avoid because
that loads the repository's real .env and opens the real stats.db. `setUpModule`
imports it with both turned away, and puts back everything the import changes.
"""

import asyncio
import importlib
import json
import os
import pathlib
import shutil
import sys
import tempfile
import threading
import types
import unittest
from unittest import mock

from render import MAX_NAME, plain_name
from teto_client import TetoClient, TetoError, TetoTimeout

try:
    import discord
    import dotenv  # noqa: F401 — discord_bot needs it; its absence is a skip
    import matplotlib  # noqa: F401 — the same
except ModuleNotFoundError as missing:  # pragma: no cover - depends on the environment
    if missing.name not in {"discord", "dotenv", "matplotlib"}:
        raise
    discord = None

#: `test_changelog_wiring` installs a stub `discord` on a bare box.
REAL_DISCORD = discord is not None and hasattr(discord, "InteractionType")
needs_discord = unittest.skipUnless(REAL_DISCORD, "the bot's dependencies are not installed")

ROOT = pathlib.Path(__file__).resolve().parent.parent
needs_bridge = unittest.skipUnless(
    shutil.which("bun") and (ROOT / "node_modules" / "@haelp" / "teto").is_dir(),
    "bun, or the root `bun install`, is missing; the bridge cannot run")

discord_bot = None


def setUpModule():
    global discord_bot
    if not REAL_DISCORD:
        return
    import archive_commands
    import puzzle_commands
    from discord.ext import commands

    scratch = tempfile.TemporaryDirectory()
    unittest.addModuleCleanup(scratch.cleanup)
    environ = mock.patch.dict(
        os.environ, {"STATS_DB": str(pathlib.Path(scratch.name) / "stats.db")})
    # The import hands its database to two modules and wraps discord.py's send
    # methods. Patching each with what it already is puts it back afterwards.
    changed = [
        mock.patch.object(owner, name, getattr(owner, name)) for owner, name in (
            (puzzle_commands, "recap_db"), (archive_commands, "sync_db"),
            (discord.abc.Messageable, "send"), (discord.InteractionResponse, "send_message"),
            (discord.Webhook, "send"), (discord.Message, "reply"),
            (commands.Context, "send"), (commands.Context, "reply"))]
    for patch in (environ, mock.patch("dotenv.load_dotenv"), *changed):
        patch.start()
        unittest.addModuleCleanup(patch.stop)
    discord_bot = importlib.import_module("discord_bot")
    unittest.addModuleCleanup(sys.modules.pop, "discord_bot", None)
    unittest.addModuleCleanup(discord_bot.db.close)


# ── The bridge ────────────────────────────────────────────────────────────────

def replay(events_changed=lambda events: None, **round_fields) -> str:
    """
    A small replay with line clears in it: pieces hard dropped into a board four
    columns wide. (`boardheight` is the width; server.ts says why.)
    """
    events = [{"frame": 0, "type": "start", "data": {}}]
    for piece in range(60):
        at = 30 + piece * 20
        side = "moveLeft" if piece % 2 == 0 else "moveRight"
        for offset, kind, key in ((0, "keydown", side), (1, "keyup", side),
                                  (2, "keydown", side), (3, "keyup", side),
                                  (6, "keydown", "hardDrop"), (7, "keyup", "hardDrop")):
            events.append({"frame": at + offset, "type": kind,
                           "data": {"key": key, "subframe": 0}})
    events.append({"frame": events[-1]["frame"] + 20, "type": "end", "data": {}})
    events_changed(events)
    return json.dumps({"replay": {"rounds": [[{
        "id": "1", "username": "ada",
        "replay": {"events": events, "options": {"seed": 7, "boardheight": 4}},
        **round_fields}]]}})


@needs_bridge
class ReplaysTheEngineCannotFinish(unittest.TestCase):
    """Each of these used to spin the bridge for ever; five seconds is plenty."""

    def parse(self, text: str) -> dict:
        with TetoClient(server_dir=ROOT / "server", deadline_s=5) as client:
            return client.parse_replay(text)

    def assertRefused(self, change) -> None:
        with self.assertRaises(TetoError) as raised:
            self.parse(replay(change))
        self.assertNotIsInstance(raised.exception, TetoTimeout)

    def test_an_ordinary_replay_is_read(self):
        clears = self.parse(replay())["clears"]
        self.assertGreater(len(clears), 10)
        self.assertEqual(clears[0]["username"], "ada")

    def test_a_frame_lower_than_the_one_before(self):
        self.assertRefused(lambda events: events[50].update(frame=1))

    def test_a_missing_frame(self):
        self.assertRefused(lambda events: events[50].pop("frame"))

    def test_a_frame_that_is_not_a_whole_number(self):
        for frame in (400.5, "400", None):
            with self.subTest(frame=frame):
                self.assertRefused(lambda events: events[50].update(frame=frame))

    def test_a_negative_first_frame(self):
        self.assertRefused(lambda events: events[0].update(frame=-1))

    def test_a_frame_too_far_away_to_reach(self):
        self.assertRefused(lambda events: events[-2].update(frame=10**12))

    def test_an_end_too_far_away_to_reach(self):
        self.assertRefused(lambda events: events[-1].update(frame=10**9))

    def test_an_end_with_no_frame_still_ends_the_round(self):
        # Played back before the check existed, so still played back.
        result = self.parse(replay(lambda events: events[-1].pop("frame")))
        self.assertGreater(len(result["clears"]), 10)

    def test_json_that_is_not_a_replay_does_not_end_the_bridge(self):
        with TetoClient(server_dir=ROOT / "server", deadline_s=5) as client:
            for text in ('{"replay":{}}', '{"replay":{"rounds":[[{}]]}}', "{}", "3"):
                with self.subTest(text=text), self.assertRaises(TetoError) as raised:
                    client.parse_replay(text)
                self.assertNotIn("server.ts", str(raised.exception))
            self.assertTrue(client.parse_replay(replay())["clears"])


# ── The client's deadline ─────────────────────────────────────────────────────

@unittest.skipIf(sys.platform == "win32", "the stand-in is a script with a shebang")
class ABridgeThatHangs(unittest.TestCase):
    """A stand-in for bun that hangs, and will not die of SIGTERM."""

    HEAD = ("import json, signal, sys\n"
            "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n")
    READY = "print(json.dumps({'type': 'ready'}), flush=True)\n"
    SPIN = "while True: pass\n"

    def client(self, script: str) -> TetoClient:
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        path = pathlib.Path(scratch.name) / "bun"
        path.write_text(f"#!{sys.executable}\n{self.HEAD}{script}")
        path.chmod(0o755)
        return TetoClient(server_dir=scratch.name, bun_path=str(path), deadline_s=1)

    def assertGone(self, process) -> None:
        self.assertEqual(process.wait(timeout=5), -9)
        for pipe in (process.stdout, process.stderr):
            pipe.close()

    def test_a_parse_that_never_ends_is_given_up_and_the_bridge_killed(self):
        with self.client(self.READY + "sys.stdin.readline()\n" + self.SPIN) as client:
            process = client._proc
            with self.assertRaises(TetoTimeout):
                client.parse_replay("{}")
            self.assertGone(process)

    def test_a_bridge_that_stops_reading_cannot_hold_the_request(self):
        # Bigger than a pipe holds, so it is the write that blocks.
        with self.client(self.READY + self.SPIN) as client:
            process = client._proc
            with self.assertRaises(TetoTimeout):
                client.parse_replay("x" * 2_000_000)
            self.assertGone(process)

    def test_a_bridge_that_never_says_ready_is_killed(self):
        client = self.client(self.SPIN)
        with self.assertRaises(TetoTimeout):
            client.start()
        self.assertGone(client._proc)

    def test_an_answer_in_time_is_returned_and_the_bridge_left_running(self):
        answer = "print(json.dumps({'status': 'ok', 'clears': []}), flush=True)\n"
        client = self.client(self.READY + f"for _ in sys.stdin: {answer}")
        with client:
            for _ in range(2):
                self.assertEqual(client.parse_replay("{}")["clears"], [])
            self.assertIsNone(client._proc.poll())
            client._proc.kill()     # it ignores the SIGTERM that stop() sends first


# ── Names ─────────────────────────────────────────────────────────────────────

class Names(unittest.TestCase):
    def test_a_real_name_is_unchanged(self):
        for name in ("czsmall0402", "the_one-9", "日本"):
            self.assertEqual(plain_name(name), name)

    def test_nothing_that_can_leave_the_code_block_survives(self):
        self.assertEqual(plain_name("```@everyone\n<@1>\u2028\u202e\x00\ud800 ```"),
                         "@everyone<@1>")

    def test_a_long_name_is_cut(self):
        self.assertEqual(len(plain_name("x" * 1_000_000)), MAX_NAME)

    def test_a_name_with_nothing_left_still_shows_as_something(self):
        self.assertEqual(plain_name("```"), "(no name)")


# ── The bot ───────────────────────────────────────────────────────────────────

class Upload:
    """The parts of a `discord.Attachment` the handler reads."""

    def __init__(self, data: bytes = b"{}", size: "int | None" = None):
        self.filename = "game.ttrm"
        self.size = len(data) if size is None else size
        self._data = data
        self.reads = 0

    async def read(self) -> bytes:
        self.reads += 1
        return self._data


def clears_for(*usernames: str) -> list[dict]:
    return [{"username": name, "round": 0, "timeSeconds": 9.0, "clearType": "quad",
             "linesCleared": 4, "attack": 4, "isBTB": False, "b2b": -1, "combo": 0,
             "board": []} for name in usernames]


@needs_discord
class WhatTheBotPosts(unittest.IsolatedAsyncioTestCase):
    async def highlights(self, *usernames: str) -> list[dict]:
        """Everything sent for a replay between these players."""
        bridge = mock.MagicMock()
        bridge.return_value.__enter__.return_value.parse_replay.return_value = {
            "clears": clears_for(*usernames)}
        send = mock.AsyncMock()
        with mock.patch.object(discord_bot, "TetoClient", bridge):
            await discord_bot._parse_and_respond(send, Upload(), 3)
        return [call.kwargs for call in send.await_args_list]

    async def test_a_name_cannot_close_the_code_block(self):
        _header, block = await self.highlights("```@everyone <@&123> <@456> ```")
        text = block["content"]
        self.assertEqual(text.count("```"), 2)
        self.assertTrue(text.startswith("```") and text.endswith("```"))
        self.assertIn("@everyone", text)

    async def test_a_huge_name_is_one_message(self):
        self.assertEqual(len(await self.highlights("x" * 1_000_000)), 2)

    async def test_a_crowd_is_a_fixed_number_of_messages_and_a_file(self):
        sent = await self.highlights(*(f"player{n:03}" for n in range(400)))
        self.assertEqual(len(sent), 1 + discord_bot.MAX_BLOCKS + 1)
        whole = sent[-1]["file"].fp.read().decode("utf-8")
        self.assertIn("player000", whole)
        self.assertIn("player399", whole)

    async def test_two_players_get_no_file(self):
        sent = await self.highlights("ada", "bob")
        self.assertEqual(len(sent), 2)
        self.assertFalse(any("file" in message for message in sent))


@needs_discord
class WhatTheBotReads(unittest.IsolatedAsyncioTestCase):
    async def test_a_file_over_the_limit_is_refused_unread(self):
        upload = Upload(size=discord_bot.MAX_REPLAY_MB * 1024 * 1024 + 1)
        send = mock.AsyncMock()
        await discord_bot._parse_and_respond(send, upload, 3)
        self.assertEqual(upload.reads, 0)
        self.assertIn("too big", send.await_args.kwargs["content"])

    async def test_only_so_many_at_once_and_the_loop_stays_free(self):
        release = threading.Event()
        self.addCleanup(release.set)

        def slow(_replay_json, _top_x):
            release.wait(10)
            return "done"

        with mock.patch.object(discord_bot, "_capture_highlights", slow):
            running = [asyncio.create_task(discord_bot._parse_and_respond(
                mock.AsyncMock(), Upload(), 3)) for _ in range(discord_bot.MAX_PARSES)]
            while not discord_bot.PARSE_SLOTS.locked():
                await asyncio.sleep(0)

            extra, send = Upload(), mock.AsyncMock()
            await asyncio.wait_for(discord_bot._parse_and_respond(send, extra, 3), 2)
            self.assertEqual(extra.reads, 0)
            self.assertIn("try again", send.await_args.kwargs["content"])
            self.assertFalse(any(task.done() for task in running))

            release.set()
            await asyncio.gather(*running)
            # And the slots come back.
            await discord_bot._parse_and_respond(send, extra, 3)
            self.assertEqual(extra.reads, 1)

    async def test_a_slot_comes_back_after_a_failure(self):
        for error in (TetoTimeout("gave up"), RuntimeError("x" * 5000)):
            send = mock.AsyncMock()
            with mock.patch.object(discord_bot, "_capture_highlights", side_effect=error):
                for _ in range(discord_bot.MAX_PARSES + 1):
                    await discord_bot._parse_and_respond(send, Upload(), 3)
            for call in send.await_args_list:
                self.assertIn("rror: ", call.kwargs["content"])
                self.assertLessEqual(len(call.kwargs["content"]), 2000)


class Sent(Exception):
    """Raised in place of the request, carrying what it would have sent."""


def intercept(owner, name: str):
    """Replaces an HTTP call with one that raises `Sent` with its message body."""
    async def call(*_args, params=None, payload=None, **_kwargs):
        body = payload if params is None else params.payload
        raise Sent(body.get("data", body))
    return mock.patch.object(owner, name, call)


@needs_discord
class WhoTheBotPings(unittest.IsolatedAsyncioTestCase):
    """
    Read off the request itself, by every route the bot sends on: discord.py
    applies the bot's default in a different place for each.
    """

    async def body(self, sending) -> dict:
        with self.assertRaises(Sent) as raised:
            await sending
        return raised.exception.args[0]

    async def test_a_message_that_says_nothing_about_mentions_pings_nobody(self):
        bot = discord_bot.bot
        from discord.webhook.async_ import AsyncWebhookAdapter
        from test_tracked_tree import gateway_interaction

        interaction = discord.Interaction(
            data=gateway_interaction(1, "highlights"), state=bot._connection)
        channel = bot.get_partial_messageable(5)
        with intercept(bot.http, "send_message"), \
                intercept(AsyncWebhookAdapter, "execute_webhook"), \
                intercept(AsyncWebhookAdapter, "create_interaction_response"):
            for route, sending in (
                ("channel", channel.send("@everyone <@1>")),
                ("reply", channel.get_partial_message(6).reply("@everyone <@1>")),
                ("followup", interaction.followup.send("@everyone <@1>")),
                ("response", interaction.response.send_message("@everyone <@1>")),
            ):
                with self.subTest(route=route):
                    mentions = (await self.body(sending))["allowed_mentions"]
                    self.assertEqual(mentions["parse"], [])
                    self.assertFalse(mentions.get("replied_user"))

    async def test_the_recap_still_pings_the_players_it_names(self):
        # The one message meant to. The bot's default is merged into what a send
        # asks for, so this is where "nobody" could silently win.
        bot = discord_bot.bot
        channel = bot.get_partial_messageable(5)
        announcement = channel.get_partial_message(6)
        there = types.SimpleNamespace(fetch_message=mock.AsyncMock(return_value=announcement))
        play = types.SimpleNamespace(guild_id=1, day=2, channel_id=5, message_id=6)
        with intercept(bot.http, "send_message"), \
                mock.patch.object(bot, "get_channel", return_value=there), \
                mock.patch.object(discord_bot.puzzle_commands, "recap_payload", mock.AsyncMock()), \
                mock.patch.object(discord_bot.puzzle_recap, "format_recap", return_value="<@1>"), \
                mock.patch.object(discord_bot.puzzle_recap, "claim", return_value=True):
            body = await self.body(discord_bot._post_recap(play))
        self.assertEqual(body["allowed_mentions"]["parse"], ["users"])
        self.assertFalse(body["allowed_mentions"].get("replied_user"))


if __name__ == "__main__":
    unittest.main()
