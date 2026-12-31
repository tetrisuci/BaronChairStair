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

def replay(events_changed=lambda events: None, options=None, **round_fields) -> str:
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
        "replay": {"events": events, "options": {"seed": 7, "boardheight": 4, **(options or {})}},
        **round_fields}]]}})


class BridgeTest(unittest.TestCase):
    def parse(self, text: str) -> dict:
        with TetoClient(server_dir=ROOT / "server", deadline_s=5) as client:
            return client.parse_replay(text)

    def assertRefused(self, change=lambda events: None, says="", **fields) -> None:
        with self.assertRaises(TetoError) as raised:
            self.parse(replay(change, **fields))
        self.assertNotIsInstance(raised.exception, TetoTimeout)
        self.assertIn(says, str(raised.exception))


@needs_bridge
class ReplaysTheEngineCannotFinish(BridgeTest):
    """Each of these used to spin the bridge for ever; five seconds is plenty."""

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


def hard_drops(count: int, *first: dict, per_frame: int = 1):
    """Replaces the events with these, then pieces dropped from frame 60 on."""
    def change(events: list) -> None:
        events[:] = [*first, *({"frame": 60 + n // per_frame, "type": "keydown",
                                "data": {"key": "hardDrop", "subframe": 0}}
                               for n in range(count)),
                     {"frame": 60 + count, "type": "end", "data": {}}]
    return change


def garbage(amount: int) -> list[dict]:
    """That many rows sent to the player, ready to come in with the next piece."""
    data = {"type": "garbage", "gameid": 2, "ackiid": 0, "iid": 1, "size": 1}
    return [{"frame": 1, "type": "ige", "data": {"type": "interaction",
                                                 "data": {**data, "amt": amount}}},
            {"frame": 1, "type": "ige", "data": {"type": "interaction_confirm", "data": data}}]


def targets(count: int) -> dict:
    return {"frame": 1, "type": "ige", "data": {"type": "target", "data": {"targets": [2] * count}}}


@needs_bridge
class ReplaysThatWouldFillTheMemory(BridgeTest):
    """
    Small files that made the bridge hold gigabytes, on the box the game runs on.
    Sized here so that a bridge without the limits answers them, not so that it
    fills the memory of whoever runs the tests.
    """

    def test_brackets_too_deep_to_be_a_replay(self):
        # Refused before it is parsed: the parsing is what filled the memory.
        whole = json.loads(replay())
        for text in ("[" * 1_000_000,
                     "[" * 101 + "]" * 101,
                     '{"a":' * 101 + "0" + "}" * 101,
                     json.dumps({"x": json.loads("[" * 100 + "]" * 100), **whole})):
            with self.subTest(text=text[:20]), self.assertRaises(TetoError) as raised:
                self.parse(text)
            self.assertIn("nested too deeply", str(raised.exception))

    def test_more_objects_and_lists_than_a_replay_has(self):
        for part in ("[]", "{}"):
            text = '{"x":[' + ",".join([part] * 500_000) + "]," + replay()[1:]
            with self.subTest(part=part), self.assertRaises(TetoError) as raised:
                self.parse(text)
            self.assertIn("too many parts", str(raised.exception))

    def test_brackets_side_by_side_or_in_text_are_not_depth(self):
        for extra in ([[]] * 1000, "[" * 1000, '\\"' + "[{" * 1000, "\\", ["\\", '"', "[" * 1000]):
            with self.subTest(extra=str(extra)[:20]):
                text = json.dumps({"x": extra, **json.loads(replay())})
                self.assertTrue(self.parse(text)["clears"])

    def test_a_board_that_is_not_a_board(self):
        for side in ("boardwidth", "boardheight"):
            for size in (101, 0, -5, 10.5, "20"):
                with self.subTest(side=side, size=size):
                    self.assertRefused(options={side: size}, says="its board")

    def test_an_unusual_board_is_still_read(self):
        for options in ({"boardwidth": 100}, {"boardwidth": None}, {"boardwidth": 40}):
            with self.subTest(options=options):
                self.assertTrue(self.parse(replay(options=options))["clears"])

    def test_a_name_or_id_too_long_to_repeat_in_every_clear(self):
        for field in ("username", "id"):
            for value in ("x" * 65, ["x" * 65]):
                with self.subTest(field=field, value=value):
                    self.assertRefused(says="name", **{field: value})
        self.assertTrue(self.parse(replay(username="x" * 64, id="x" * 64))["clears"])

    def test_pieces_that_fall_and_clear_by_themselves(self):
        # The smallest file of all: no key is pressed in it.
        self.assertRefused(
            lambda events: events.__setitem__(slice(None), [{"frame": 100_000, "type": "end"}]),
            options={"boardheight": 1, "boardwidth": 1, "g": 1000, "lockresets": 0},
            says="far too much")

    def test_a_garbage_cap_that_lets_everything_in_with_one_piece(self):
        # Played back, not refused: only the rows that could never be seen go.
        cap = {"garbagecap": 10**9, "garbagecapmax": 10**9}
        result = self.parse(replay(hard_drops(5, *garbage(600_000)), options=cap))
        self.assertIn("gb", result["clears"][0]["board"][0])

    def test_garbage_let_in_by_many_pieces_on_one_frame(self):
        self.assertRefused(hard_drops(1000, *garbage(10**9), per_frame=1000),
                           options={"boardheight": 10, "garbagecap": 1000, "garbagecapmax": 1000},
                           says="far too much")

    def test_attacks_sent_to_a_crowd(self):
        # One column wide, so every piece clears and the combo never ends.
        alone = {"boardheight": 1, "garbagemultiplier": 100}
        self.assertRefused(hard_drops(5, targets(1001)), options=alone, says="targets")
        self.assertRefused(hard_drops(2000, targets(1000)), options=alone, says="far too much")

    def test_a_long_match_is_still_read(self):
        # Thirteen rounds of three minutes at five pieces a second: about 8,000
        # clears and 5 MB, which is more than people play.
        def change(events):
            hard_drops(1100)(events)
            for event in events:
                event["frame"] *= 12

        match = json.loads(replay(change))
        [[player]] = match["replay"]["rounds"]
        match["replay"]["rounds"] = [[player] * 4] * 13
        self.assertGreater(len(self.parse(json.dumps(match))["clears"]), 8000)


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

    async def test_one_at_a_time_and_the_loop_stays_free(self):
        # One, not merely few: two of the worst files are more than the box has.
        release = threading.Event()
        self.addCleanup(release.set)

        def slow(_replay_json, _top_x):
            release.wait(10)
            return "done"

        with mock.patch.object(discord_bot, "_capture_highlights", slow):
            first = Upload()
            running = asyncio.create_task(
                discord_bot._parse_and_respond(mock.AsyncMock(), first, 3))
            while not first.reads:
                await asyncio.sleep(0)

            extra, send = Upload(), mock.AsyncMock()
            await asyncio.wait_for(discord_bot._parse_and_respond(send, extra, 3), 2)
            self.assertEqual(extra.reads, 0)
            self.assertIn("try again", send.await_args.kwargs["content"])
            self.assertFalse(running.done())

            release.set()
            await running
            # And the slot comes back.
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
