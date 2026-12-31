# Puzzle — the daily Tetris puzzle

Four modern Tetris puzzles a day — an easy, a medium, a hard and an extreme —
played inside Discord as an
[Activity](https://discord.com/developers/docs/activities/overview). Everyone
in the server gets the same four, they change at midnight, solving any one of
them keeps a streak, and the result pastes into a channel as a spoiler-light
grid. Alongside them run puzzle rush (five minutes, one sequence everyone
shares, as many puzzles as you can solve), 1v1 duels, and a builder for writing
new puzzles.

The puzzles come from the Tetris at UCI puzzle archive, which stores each one as
a pair of [Blueprint](https://bp.tali.software) codes — the position and the
author's own solution. This project decodes both, replays the solution through a
real TETR.IO engine to learn what it actually sends, and uses that number as the
day's target.

```
../tmp/*.csv ──► tools/build-puzzles.ts ──┬─► data/puzzles.json   ──► server ──► browser
                                          └─► data/solutions.json ──► server (reveals only)
   archive           decode + replay            138 puzzles       daily     the game
```

## What is in here

| Path | What it is |
| --- | --- |
| `shared/blueprint/` | Blueprint `b1@…` codes both ways: bit reader and writer, opcodes, playfield geometry |
| `shared/tetris/` | One engine configuration, a placement pathfinder, and the run verifier |
| `shared/puzzle.ts` | The puzzle data model, shared by the build, the server, and the client |
| `shared/daily.ts` | Which puzzle belongs to which day |
| `shared/rush.ts` | Which puzzles a rush deals out, and in what order |
| `shared/rng.ts` | Seeded shuffling for both of those. A day's puzzles are derived once, then pinned in SQLite; the rush is re-derived from each run's seed, over the day's pinned pool |
| `tools/` | The build pipeline and its diagnostics |
| `server/` | Hono + Bun: OAuth exchange, daily puzzle, puzzle rush, run verification, SQLite |
| `client/` | The activity itself — canvas playfield and interface |
| `client/public/fonts/` | Archivo and DM Mono, self-hosted (see below) |
| `puzzledb/` | db.tetrisatuci.org: a read-only public view of the archive and of how every finished day went, as its own process and build — see [its README](puzzledb/README.md) |

## Running it locally

```sh
bun install
bun run puzzles       # ../tmp/*.csv -> data/puzzles.json (committed)
                      #               -> data/solutions.json (never committed)
                      # needs the club's sheets in the repo root's tmp/;
                      # skip it to play the committed data/puzzles.json
bun run build         # client -> dist/
bun run dev           # server on :3001, serving dist/
```

Open <http://localhost:3001>. With no Discord credentials set there is nothing to
sign in to, so the server hands out a single local guest identity and everything
else works normally. For a live-reloading client, run `bun run dev:client` alongside
`bun run dev` and use <http://localhost:3000>.

Useful commands:

```sh
bun test                                 # decoder, verifier, routes, and archive checks
bun run tools/inspect-puzzle.ts 13 70    # why a given archive entry will not build
bun run tools/find-alternates.ts --only 15   # other ways a puzzle can be solved
bun run typecheck
```

### Is this puzzle only solvable the way I meant?

`tools/find-alternates.ts` searches a puzzle for lines that meet its goal, using
the game's own reachability, kick choice and end-of-run rules so that what it
finds is what a player could actually do.

It answers two different questions and only one of them is a proof.

- **"My condition is loose."** One alternate is enough. A puzzle finishable by a
  line its author did not intend usually has a condition that says less than the
  sentence beside it.
- **"My condition is tight."** Only an `exhausted` search that found at least one
  line may say this. Every other `stopped:` reason means the budget ran out with
  ground unexplored, and the report always says which — a truncated search read
  as a clean bill of health is the one failure this tool must not produce.
- **"Nobody can finish it."** An exhausted search that found *no* line has proved
  the puzzle unsolvable. That is its own answer and reported as `NOBODY CAN
  SOLVE`, because counted among the tight ones it would be a clean bill of health
  for the most broken puzzle there is.

**Exhausting is rarer than "short puzzles finish" suggests.** Measured across the
archive at a twenty-second budget: every puzzle of three pieces or fewer
exhausts, four-piece 5 times in 8, five-piece 4 in 8, six-piece 1 in 10, and
nothing of seven or more ever does. So most of the archive can be reported on but
never cleared.

**And "exhausted" is scoped to the default soft drop.** The reachability walk
drops a piece with `Tetromino.softDrop`, which falls all the way to rest — what
the engine does at `sdf 41`, the default, and not what it does below it, where a
held drop descends `0.05 × sdf` rows a frame and the piece can stop part-way and
slide under an overhang. Comparing that walk against a one-row-step walk over the
first piece of all 138 puzzles, 4 boards already have seats only the step walk
reaches. So it is a proof about a player on the default handling, which is nearly
everybody, and not about one who has turned it down. `--seconds` raises the
per-puzzle budget, `--only 15,37` narrows it, and `--write` files what it finds
as `enumerated` rows credited to nobody — which is what stops the first player
to *play* one of those lines being paid for rediscovering it. That holds only
for the server's own database: `--write` opens `DATABASE_PATH` and otherwise
falls back to `data/puzzles.sqlite`, not the server's `data/daily.sqlite`, so
on a box that leaves `DATABASE_PATH` unset, set it to the live database or the
rows land in a file nothing reads.

Its findings agree with the archive where the archive has an opinion: puzzle 15's
goal text reads "Clear 1 TSD (2 solutions)", written by a person years before any
of this, and an exhaustive search finds exactly two.

**What the suite can and cannot see.** Most of it needs no browser: the engine,
the verifier, the routes and the duel referee are all plain data in and plain
data out. `tests/render.test.ts` and eight other suites add a document through
**happy-dom**, which builds a real DOM and cascades real stylesheets, so "which
rules apply to this element" and "what did this component actually build" are
testable — `render.test.ts` is where the scroll-container and retry-wiring
tests live. Each file builds its own `Window` and puts the globals back when it
is done, rather than happy-dom being registered as a preload, because `bun test`
shares a process and the server suite leans on Bun's own `fetch` and `Request`,
which a global DOM registration would shadow.

happy-dom does **no layout**. Nothing in the suite can tell you that a card
overflowed its screen, that a wheel event chained to a parent, or that resizing
a canvas cleared it. Three bugs of exactly that shape reached a player and were
found by hand; the tests that came out of them pin the causes — the wrong run
being repainted, the wrong scroll rules on a list — and not the symptoms. The
symptoms still have to be looked at.

`tools/e2e-submit.ts` plays today's puzzle against a running server. It signs in
as a guest, so once Discord credentials are configured the deployment guard
switches guest play off and the script can no longer get a session. Point it at
a throwaway instance instead of the real one:

```sh
ALLOW_GUEST_PLAY=true PORT=3998 DATABASE_PATH=/tmp/e2e.sqlite bun run server/index.ts &
bun run tools/e2e-submit.ts http://localhost:3998
```

## Setting it up as a Discord Activity

1. **Create the application.** <https://discord.com/developers/applications> →
   New Application. Under *Activities → Settings*, enable Activities.
2. **Copy the credentials** from *OAuth2* into `activity/.env` as
   `DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET`, and set a `SESSION_SECRET`.
3. **Add exactly one OAuth2 redirect URI.** The embedded SDK never sends one —
   it expects Discord to resolve it from the application — so an app with none
   registered fails at `authorize()` with `invalid_request: Missing
   "redirect_uri" in request`, and an app with several is ambiguous. The URI is
   never navigated to in this flow, so its value is free for browser sign-in to
   use: make it your public address, `https://your-activity-host/`. Without
   browser sign-in, `https://<application id>.discordsays.com/` is the
   conventional choice.
4. **Expose the server over HTTPS.** Discord will not load an activity over
   plain HTTP. In development, `cloudflared tunnel --url http://localhost:3001`
   or `ngrok http 3001` is enough.
5. **Add a URL mapping.** *Activities → URL Mappings*: map the root prefix `/`
   to your public host. The client sends everything through `/.proxy` when it
   detects it is running inside Discord; the server accepts both forms, so no
   further configuration is needed.
6. **Launch it** from the activity picker in any voice channel, or post a link
   with `/puzzle play`.

The activity asks for two OAuth scopes. `identify` names the player on the
leaderboard. `guilds` lets the server confirm a player is really in the server
whose leaderboard they are writing to — without it, the guild is whatever the
client claims, and anyone could post into any server's standings.

Each launch still performs a fresh SDK authorization-code exchange and
authentication handshake. The client passes `prompt: "none"` so Discord can
reuse an existing approval for these scopes rather than requesting consent
again. First-time players, changed scopes, revoked grants, or a different
Discord account can still require approval. Access tokens and player sessions
remain in memory; the game does not cache another account's credentials to
skip sign-in.

If returning players see the permission screen on every launch, confirm that
the deployed client bundle includes `prompt: "none"`. Rebuild with
`bun run build` from `activity/` and follow [the deployment guide](DEPLOY.md);
pulling code and restarting the server alone leaves the old bundle in place.

### Signing in from a browser

The activity's own address can be played in an ordinary browser tab. Both halves
are off until `activity/.env` turns them on, and a page with neither says the
puzzles are played inside Discord.

- **`WEB_SIGN_IN_REDIRECT=https://your-activity-host/`** offers *Sign in with
  Discord*. The value must be the application's one registered redirect URI,
  character for character, slash included. **Replace the URI that is there; do not
  add a second**, because the embedded SDK's sign-in needs exactly one (step 3).
  The player is the same player as in Discord, with the same runs and streak.
  Discord does not say which server a browser came from, so the session takes the
  server the player last filed a daily or a rush from, if Discord confirms they
  are still in it, and otherwise none. The signed session is kept in the browser's
  `localStorage` until the player signs out. A page load picks it up for the first
  three quarters of its life (`SESSION_TTL_HOURS`, 24 by default) and after that
  asks for a new sign-in. A tab left open can still outlive its session: the page
  then says so, with a button to sign in again, and a daily solve that was refused
  is kept in `localStorage` and sent once the same player is back. Signing in again
  in another tab is enough: the old one goes on with that session.
  Discord's access token is never sent to the page.
- **`ALLOW_GUEST_PLAY=true`** offers *Play as a guest*: the day's puzzles, the
  archive and practice rush. Runs are judged but no result is saved; settings are
  kept in the browser's `localStorage`. Every guest is one shared identity, so
  `server/guest.ts` lists the only routes one may call. The boards and profiles
  are not on it: they hold Discord ids, and the names of players who asked to be
  hidden from db.tetrisatuci.org. Player-written puzzles are left out of the
  archive and the rush as well, because they carry their author's Discord name.
  One dealt as a daily can be played, and is credited to "a player".

To try the guest's view on a local checkout, run with `ALLOW_GUEST_PLAY=practice`;
`true` there gives the unrestricted local guest.

### The bot commands

`client/puzzle_commands.py` registers `/puzzle play`, which posts the activity
link, and `/puzzle changelog`, which returns recent changes privately on request.
Puzzle details and boards stay in the activity. The bot reads the day number
only to remember where tomorrow's recap should reply.
Set these in the repo-root `.env`:

```
PUZZLE_APP_ID=<the application id>
PUZZLE_API=https://your-activity-host
PUZZLE_API_KEY=<same value as BOT_API_KEY in activity/.env>
```

Without `PUZZLE_APP_ID` the command is still registered; it just explains
what is missing.

## How a run is scored

A sheet has a fixed board, a fixed queue, and a damage target taken from the
author's own solution. Reach the target and the sheet is approved. Restart as
often as you like — restarts are counted and shared, but only the attempt that
solves it is filed, and the first filing of the day is the one that sticks.

**The client never reports a score.** It submits the keys it pressed, with frame
and sub-frame timing, and the server replays them through the same engine on the
same puzzle. The number on the leaderboard is one the engine produced from
inputs somebody actually made, using the handling the attempt was played
under — which is frozen when the attempt starts, so changing it mid-run
restarts rather than scoring a game nobody played.

**Times are a claim, not a measurement.** The leaderboard ranks by *total time
on the puzzle* — wall clock from opening it to solving it, across every restart,
which is what a player actually experiences. That number comes from their own
clock and cannot be verified; the server only bounds it, so it can never be less
than the solving attempt provably took nor more than a day. The solving
attempt's own duration *is* verified, by replaying its inputs. Whether a run
solved the puzzle is fully verified; how fast is a friendly scoreboard.

## Puzzle rush

Five minutes, and as many puzzles as fit inside them. A rush deals out a
sequence of forty and you work down it: solve one and the next arrives, or
spend one of two skips on the one you cannot see. A dead board — every piece
placed without reaching the target — ends nothing and deals the same puzzle
again, so a failed attempt costs time and nothing else, and a puzzle is only
ever left behind by being solved or by being skipped. Skip is a rebindable key
like every other, `S` by default; in the daily it does nothing, because there
is nothing to skip to.

**The ramp is by rung, not by rating.** A rush climbs in bands three wide, and
the order inside a band is whatever the shuffle made it. Ordering on the rating
itself gave every run the same strictly ascending ladder — which reads as a
fixed list even when the puzzles on it are new, and on a replay of the same day
it *was* one. Difficulty still only ever climbs: nothing from an easier band
arrives after something from a harder one.

### Discoveries

Every solved daily run, every solve of a puzzle opened from Explore, and every
replay of a daily the player has already solved (*Play again*) is filed as a
*solution* — the placements, the log they were derived from, and what the
engine scored them. All three reach the puzzle's Solutions menu. A rush run files
none: its segments are scored for the rush alone. A run whose line nobody had
recorded before is a discovery, and the Discoveries board counts them.

**When two solutions are the same solution** is the whole of it. Placements as
an unordered set, cells sorted within each placement, plus the run's own totals.
Order is deliberately not part of it: whichever piece finishes the board is the
one credited with the line, so keying on that made left-then-right and
right-then-left two discoveries of the same answer.

The rules that stop it being a measure of who plays most live in the query, not
in a stored flag, so they can be retuned without re-crediting anybody:

- only lines a player actually played — enumerated and reference lines are
  credited to nobody,
- only lines that solved the puzzle or sent more attack than it asked for, not
  ones that merely reach the target while missing the goal's clears,
- every distinct line, several on one puzzle included — the same line found
  twice, by the same player or another, is still one, and it is the first
  finder's.

Lines that hit the target attack exactly while missing the required clears are
still *filed*, and still count for nothing. The review tool's `off-goal` badge
counts every line on the puzzle as it stands that missed the clears, past the
target or not, and those lines are the clearest evidence a puzzle's condition
says less than its goal sentence does.

**Everyone gets the same sequence on the same day**, for the run that counts,
which is the only way the board compares like with like. That is the run that goes on the leaderboard,
and the first one filed is the one that sticks: a rush cannot improve on itself
the way an unsolved puzzle can be solved later, so nothing else would stop a
player opening rush after rush and keeping the best.

**Play it as often as you like.** What a filed run spends is the scoring, not
the puzzles. The day's shared sequence belongs to the run that is scored and to
that one only — everyone gets the same forty in the same order for the attempt
that reaches the board, which is the whole basis for comparing two players —
and every run after it draws its own. A replay dealing the identical stack
would be a memory test rather than another go at the mode. `ranked` is decided
by the server when the rush opens and travels inside the signed ticket, so a
fourth run cannot come back claiming to be the first, and the seed is the
server's either way, so nobody can re-roll for a gentle sequence without paying
five minutes for it.

**A rush ends on its own screen**, listing every puzzle it reached in the order
they came, marked solved or not, each one a way back into that puzzle on its
own. Losing one to the clock is the moment you most want another look at it,
and the stack used to disappear with the buzzer. The marks are the verifier's
account rather than the client's — a screen calling something solved that the
server had just refused would be the one place the two disagree in front of the
player.
Ranking is by solves, and between two players on the same count, by whoever
reached their last solve soonest.

**The all-time board never resets.** Beside the day's rush board is a record
book: every player's best run ever, in two scopes — everyone, and this server.
The daily board answers "who ran today" and is empty for most of a morning; a
record that expired at midnight would not be a record. Each row is dated with
the day it was set, because a board that never resets otherwise reads as though
everything on it happened recently. Only ranked runs are ever stored, so
practice and replays cannot reach it.

**The sequence is derived, not stored**, from the day's pool and the run's
seed — the same discipline as the daily rotation, for a stronger reason: the
server has to be able to re-derive exactly what a player was given in order to
check a run it never watched. The seed travels in the ticket; the pool is the
one thing written down, the way `day_puzzles` holds the daily. The first time
anything asks for a day — today's as the server starts — its rush-eligible
puzzles and the difficulty each carried go into `day_rush`, so an accepted
submission or a re-rating cannot move a day's forty under a run in flight.
Anything longer than twenty-four pieces is set aside first, which excludes
exactly one of the 138; it runs to seventy-four, and meeting it inside five
minutes would not be a puzzle in the rush, it would be the rush. The rest are
shuffled by the run's seed, the first forty are taken, and only then are they
sorted by rung, so a rush opens gently and ends somewhere nobody reaches.
Sorting before taking rather than after would hand out the same forty easiest
puzzles every single day with only their order changing.

Unrated puzzles — `difficulty` 0 in the archive — are sorted as though they
were 8. Unrated is not the same as easy: the unrated ones ask for things like
"2 TSS, 3 TSD" over a dozen-odd pieces, and taking their zero at face value
would open every rush with a wall.

**The five minutes are measured, not claimed.** Starting a rush mints a signed
ticket carrying the day, the seed, and the instant the server stamped it;
handing the run in is the second instant, and the clock is the subtraction
between the two. The ticket is signed under its own context, so a session token
presented as one fails the signature check, and it is bound to the player it
was minted for. Nothing is written down in between, so there is no clock for
the client to move — only ten seconds of slack at the far end, for a round trip
it does not control. What comes back is inputs and nothing else: one segment
per puzzle attempted, each carrying its key log, with no puzzle id, no solved
flag and no skip flag. Position in the re-derived sequence says which puzzle a
segment was, replaying it says how it went, and skips are counted rather than
believed: an unsolved segment is either a skip or the puzzle the buzzer caught,
there can be only one of the latter, and a run leaving more than three behind
is rejected. Counting by position instead — every unsolved segment but the last
one — was wrong in both directions, excusing a final skip as the buzzer and
quietly handing everybody a third. The two numbers the client still supplies
are how many of those it meant as skips and when its last solve landed, and
both are squeezed the way the daily's *total time on the puzzle* is: the skip
count clamped to what the replay actually left unsolved and to the budget, the
time never less than the play the server replayed to reach it and never more
than the run the server timed.

**What that proves, and what it does not.** `GET /api/archive/:id` hands a
signed-in player the solution to a puzzle they have earned, and no longer to
one they have not — but the club's answers are still committed to this public
repository, inside `data/archive/puzzles.sqlite`. The scheme therefore proves
exactly one thing: that the submitted inputs legally solve those puzzles, in
that order, inside five minutes the server measured itself. It does not prove a
human made them, and a scripted client beats it. A fixed sequence per day also
means whoever plays later knows what is coming — the daily's own trade, forty
puzzles at a time.

## Explore's alternate solutions

Explore has two tabs. **Puzzles** is the explorer it always was. **Alternate
solutions** lists every alternate on file, across every puzzle: a line a player
found that the Discoveries board credits — it solved the puzzle, or sent more
attack than it asked for — and that still describes the board (`CREDITED AND
LIVE`, `server/discovery-sql.ts`). Never the maker's own answer, never the batch
search's lines, never a line on a board an edit has since voided.

It sorts by date found, difficulty, puzzle name, puzzle number, attack or pieces,
with a button to reverse the direction. The order is `shared/alternate-sort.ts`,
which db.tetrisatuci.org's Alternates page uses too. Each row says which puzzle,
who found the line and how long ago; clicking it steps that exact line on the
board, through the puzzle's own Solutions gallery (or opens the menu, if the line
has left the gallery since). The list is fetched each time the tab is opened,
and the tab choice lasts for the session.

It reads `GET /api/alternates` (signed in; under the blanket game limit, like
`/api/archive`). What a reader is told about each line is decided per row, by
`alternateRows` in `server/alternates.ts`:

- **Omitted** — a puzzle `maySeeSolution` refuses: one of today's tiers this
  player has not solved, or a duel round they are in. A shut row would still
  hint that somebody found another way through the board they are about to be
  scored on, so it is not listed at all. Lines on a puzzle this box does not
  have are dropped too.
- **Locked** — a puzzle this player has not solved. The row carries the puzzle,
  the finder and the date, and `attack`, `pieces` and `clears` arrive as null:
  a line's content is the answer, and the profile withholds it under the same
  rule. The row is shut and says "solve it first".
- **Open** — a puzzle they have solved: attack, length and clears as well.

Placements are never in the list; opening a line fetches the gallery, behind its
own gate.

## The daily recap

`GET /api/recap?guild=<id>&day=<n>` gives the bot everything it needs to look
back on one finished day in one server: which puzzle it dealt in each tier,
that server's board, its rush board, and how many consecutive days somebody
there has solved. Gated on `BOT_API_KEY`, like the other three bot routes. The
bot only asks when its recap is switched on — `PUZZLE_RECAP=on` in the bot's
`.env` — since the recap pings every player it names.

It is a separate route rather than a `?day=` on the boards because a recap
wants three things about the same day at the same instant, and a board that
answered only the first would leave the streak with no home. The day is
bounded to a *finished* one — a whole number between 1 and yesterday. That is
not defensive habit: SQLite binds `NaN`, `1.5` and `-5` without complaint and
answers every one of them with no rows, which a recap would go on to post as
"nobody played" on a day that people played. Today is refused along with the
future, because the streak counts a gap as a break, which is only honest once
the day is over.

The streak here is deliberately stricter than a player's. `Store.streak`
forgives a missing anchor day, since the player may simply not have played yet;
a recap only ever asks about a day that is already over, so the same
forgiveness would congratulate a server on a run it had just broken.

The board it returns is capped at a hundred rather than the interactive
twenty-five, and carries a `total`. Misses sort last, so the smaller cap would
have quietly deleted exactly the people a recap exists to tease.

## db.tetrisatuci.org, and what the game tells it

The puzzle database site ([`puzzledb/`](puzzledb/README.md)) publishes finished
days' boards, a page per player and the lines players have found, by reading this
server's database read-only. It cannot ask the game anything, so the game writes
down the few things the site needs and cannot work out — in `server/site-identity.ts`,
run from the `Store`'s constructor:

- **A key for every player and every server**: ten random characters
  (`players.public_key`, `guilds.public_key`), drawn once and never changed. The site
  addresses a player's page by it and never by a Discord id. The game draws them,
  rather than the site deriving them, so that the site holds no secret, and so that
  the game could link a player to their own page. It does not today: its screens
  were taken off the site's links, below.
- **Each server's name**, as Discord gave it at the last sign-in from there. The
  session route already asks Discord whether the player is in the server they
  launched from, and the answer carries the name, so recording it costs no new
  permission. A failure to record it is logged as `[site-identity]` and never stops a
  sign-in; the session still holds only the server's id. The name is cleaned of
  control and direction-override characters and clipped to 100 code points.
- **The game's time zone**, `site_facts('time_zone')`, rewritten at every start:
  the site cuts some rows by a midnight, and must take the game's.
- **Whether a player wants to be on the site at all.**

### Hide me on db.tetrisatuci.org

A switch in Settings, under *On the web*. On, the site shows the player's results as
"a player" and gives them no page; the game's own boards are unchanged. It is
`players.site_hidden` — NULL never chose, 0 shown, 1 hidden — and deliberately not a
field of `preferences`: `PUT /api/prefs` rebuilds the stored payload from the fields
it knows, the local copy wins on load, and Reset replaces every setting, and any one
of those would quietly un-hide somebody. So Reset never touches it, and the row in
the sheet is never optimistic: it shows `…` until the server answers, and repaints
only from the server's answer to a save.

| Route | |
|---|---|
| `GET /api/site-visibility` | `{ hidden, playerKey, hasFinishedDay, serverKey }`. Writes nothing — the site rebuilds on any commit, so a read that wrote would rebuild it every time somebody opened Settings |
| `PUT /api/site-visibility` | Body `{ hidden: true \| false }`; answers the same shape, read back after the write. `400` for anything but a boolean, `403` for a guest, who has no name on the site; twenty saves a minute per caller |

`playerKey` is the player's key only when the site would show them, and null while
hidden; `hasFinishedDay` says whether their page there exists yet; `serverKey` is the
session's server. The game reads only `hidden` today. The keys are kept so that links
to the site can come back without a server change. The site picks a change up within
about a minute.

The game links out from one place: the setting's *What the site shows*, inside
Discord through its own `openExternalLink`, which asks before leaving, and in a
browser as a new tab. Its leaderboards, profile and solutions do not link to the
site. Players asked to keep browsing those in the activity, so the links added with
the site were taken off again.

## 1v1

Two players in the same server, over a WebSocket. Puzzle duels are best of N on
one shared puzzle a round, first valid claim taking it and the clock expiring
as a draw; when the rounds run out before anybody has a majority, the higher
score wins the match and only level scores draw it. Rush duels are one clock and
one shared stack walked independently, most solved winning.

The list of open rooms is kept current: everybody looking for a room is sent it
again when one opens, fills, changes its rules or closes. A session with no
server — a browser sign-in by somebody who has never filed a daily or a ranked
rush from Discord — cannot see the club's rooms, and the 1v1 screen says so and
how to fix it. Such players share a list with each other only.

The room's rules belong to the host, and only while it is still a room. Mode,
best-of count, clock and a difficulty band are set in the lobby with the guest
watching the same values, and the referee refuses a change from anyone else and
refuses any change once the match is on — otherwise a host losing a best-of
could shorten it to a best-of-one they had already won. A band is checked against what
the match actually consumes, not merely against being empty: a best-of-7 drawn
from one puzzle deals that puzzle seven times, and the log that solved it the
first time solves it every time, so the match is won without playing. Rules
whose pool is smaller than the rounds they deal — or, in rush, than the stack
the clock needs — are refused in the lobby with both numbers named. The lobby
shows the host what their band leaves and what the match needs, counted by the
referee off the pool it actually deals from rather than by the client off a
listing it may have filtered differently.

A client never says it solved something. It sends the log that solves it, and
the server replays that log — verification is what reading a claim *means*,
which is why a claim has no field on it to lie in. Replaying costs about a
fifth of a millisecond, so it happens inside one turn of the event loop, and
that is the whole race resolution: two claims arriving together are decided by
the order the socket delivered them, with no clock from either player involved.
A single `await` in that path would quietly reopen it, which is why the
function carrying it says so.

A puzzle duel rests for a few seconds between rounds, and spends them showing
both players how the round was meant to go — the reference solution, on the
board they were just playing it on, steppable. The loser gets the most out of
it, which is the point: it is the only look they get at the puzzle that beat
them. It is safe only because the round is over and a duel never deals a puzzle
it has already dealt, so the answer buys nothing for the rest of the match; the
archive still refuses the answer to a puzzle in play, and the deciding round
skips the reveal because the result screen follows it in the same breath. Rush
has no such pause and should not — its whole shape is one unbroken clock.

The opponent is a bar and a score, never a board — a board part-way through a
puzzle is a partial solution to it, and losing should not come with a hint. The
archive likewise refuses the answer to a puzzle you are currently duelling on.

**It still cannot prove a human made the log.** `data/puzzles.json` carries no
solutions and `data/solutions.json` is untracked, but every club answer is
committed inside `data/archive/puzzles.sqlite`, which is where a deploy box
reads them from — and the pathfinder that turns a board into a keystroke log
ships in the client bundle besides, so a determined player can derive one
either way. The scheme proves a submitted log really solves the puzzle it
claims; it cannot prove a person typed it. That is the same trade the daily and
rush make, and it costs more here, because what a scripted opponent takes is
somebody's match rather than a place on a board.

## When the server is updated

A deploy either restarts the server or hands it over to a new one on the same port
([DEPLOY.md](DEPLOY.md), *Restarts and handovers*). What a player sees:

- **A hand-in waits it out.** Handing in the daily or a rush while the server is away
  shows "Reconnecting…" and tries again for about fifteen seconds — a rush only as
  long as its own grace allows — before failing as it used to. A practice clear
  tries again the same way, without the message. A
  sheet solved before the daily reset and handed in after it is refused with "That
  day is over — today's puzzles are new. Open the daily again.", rather than judged
  against the new day's puzzle.
- **A duel says why it ended.** A handover sends lobbies away with "The server is
  updating — open the lobby again" and lets every match finish on the old process; a
  restart ends everything with "The server restarted, so the duel ended." Either way
  Duel opens again straight after, which it did not after a dropped connection
  before.
- **"Update ready — reload when you're done"** appears in the header once the server
  answers with a build other than the page's own: `X-Build-Id` on every response,
  against the id compiled into the page. It never shows during a run, a rush, a duel,
  a builder test or a hand-in still retrying, and it never reloads by itself.

## The puzzle builder

Paint a board, say which pieces the solver gets, write down what they are
aiming for, and either take a `b1@…` code away with you or send the puzzle to
the club for review. It is behind **Build** on the front screen.

**The code is the artefact for anyone working outside this app, which is why
the Code panel gives you a text field rather than a save button.** The club
authors every puzzle on [bp.tali.software](https://bp.tali.software) and keeps
them in a spreadsheet as Blueprint codes, so the code worth taking away is one
that site and this decoder both read. `shared/blueprint/encode.ts` is the
inverse of the decoder and writes four opcodes — SetCells, PushBack, SwapHold
and Comment. What makes it trustworthy is not the four opcodes but the check
behind them: all 138 archived codes decode, re-encode, and decode again to the
same page.

**Submit is the other door.** It files the draft and the run its author played
on it for an officer to decide — see *Letting an officer at the review queue* —
because a puzzle nobody has played has no honest target. It needs a Discord
sign-in, and it stays shut until the draft has been played through Test.

**Two limits, before they are discovered.** A code written here carries no
active piece, so a reader opens it with the first preview in hand rather than
on the board — which is why the first glyph in the queue strip is boxed and
says so — and for the same reason `bun run puzzles` refuses one, because the
pipeline requires an active piece. It is a code to paste into blueprint or the
club's sheet, not a pipeline input. Nothing local can show that tali's own site
reads what we write; the round trip is proven against *this* decoder.

**The goal is a sentence with a parser behind it, not a set of fields.** A
blueprint code carries exactly one free-text comment and that comment *is* the
goal — `tools/build-puzzles.ts` reads it straight into `Puzzle.goal` — so
counters have nowhere to live but inside the sentence. The wording is therefore
the club's own rather than ours: `Clear 2 TSDs and 1 TST` is written verbatim
on archived puzzles, and `Clear 1 TSS, 2 TSDs, and 1 TST` — Oxford comma
included — on two more. Two rules keep the round
trip from eating anybody's work. Parsing is all-or-nothing, because `3TSD not
in one combo` is a real archived goal carrying a condition the counters have no
room for and rounding it down to "3 TSDs" would be worse than having no
counters at all. And nothing rewrites the text on its own — the sentence is
rebuilt only when a control moves, never on load. Of the 138 archived goals, 73
fill the counters and 64 stay prose; all 138 load unchanged.

**Undo is for the board.** A step is a stroke, a Clear board, or a Load. Typing
in the fields is not: a text field has the browser's own undo inside it, and a
forty-character goal used to evict the whole stack one keystroke at a time. A
Load is the one change that replaces the fields as well, so undoing one puts
those back and redoing one takes them away again. `Ctrl+Z`, `Ctrl+Shift+Z` and
`Ctrl+Y` all answer on the board; arrows move a cursor, space fills, backspace
clears.

**Test plays the draft on the board it was painted on.** The grid is already
ten cells by twenty with row 0 on the floor, which is the shape and the
direction a rendered frame arrives in — so a test needs no second playfield.
The palette steps aside and the run is painted into the cells that were being
clicked on. It is the real engine under the player's own handling, played with
the keys or with the game's own taps and drags on that same grid, and nothing
about it is scored. Nor is it filed until the author presses Submit — and then
the last run they played on this draft is what is sent, to become the puzzle's
solution and the source of its target. What it tells the author:

- **A solve exists**, because they just played one. That is the question no
  static check can answer, and this screen makes no other claim about
  solvability: a board nobody has solved is unknown, not broken.
- **Whether the goal was met, clear by clear.** The run names every clear it
  made, so `Clear 2 TSDs and 1 TST` is checked as two TSDs and one TST rather
  than as the one number underneath it. A prose goal cannot be checked and says
  so instead of quietly passing.
- **What the run sent**, which is the number a draft does not otherwise have. A
  shipped puzzle's target comes from replaying the author's reference solution,
  and a draft has no solution until somebody plays one — so a goal naming no
  attack has no target, the run plays its queue out, and the end of it offers
  the attack it sent as the figure to adopt. A target of zero would instead be
  met before the first piece landed, ending the test having proved nothing.

One rough edge, named because it looks like a bug: a quad that empties the
board is reported by the engine as a perfect clear and by nothing else, so a
goal asking for a quad reads as unmet. The clears the goal never asked for are
listed underneath, which is where that shows.

**Cells above the twentieth row are kept but not drawn.** Blueprint's field is
forty rows and this screen paints twenty, so a code brought in from elsewhere
can carry cells the grid cannot reach. They survive re-encoding rather than
being quietly dropped — Copy would otherwise hand back a smaller puzzle than
the one that was pasted in — and the warning line says how many there are and
that Clear board is what removes them.

## Letting an officer at the review queue

A puzzle a player submits from the builder lands in `submissions` with
`status = 'pending'`, and an officer decides it at `/review`.

**Set `REVIEW_SECRET` or the door is not there.** Unset, `/api/review/*` answers
`404 Review access is not enabled` — switched off rather than left open, the
same stance `BOT_API_KEY` takes for the bot routes. It is deliberately not a
required secret, so pulling this change does not stop an existing deployment
from booting.

**It is its own secret and must stay that way.** Nothing in this repo can revoke
one issued link: there is no denylist, no `jti` and no used-token table, so the
only revocation is rotating the key and restarting. Signed with
`SESSION_SECRET`, that single act would also sign out every player and
invalidate every open rush ticket — and a rush ticket is the only record that a
rush is in progress, so rotating would destroy runs mid-flight. With its own
secret, "kill every review link" costs one `unset` and a restart and no player
notices.

**Minting a link.** On the VPS, from `activity/`:

```sh
bun run review-link -- hannah              # 15 minutes
bun run review-link -- hannah --minutes 5
```

It signs a string, prints it and exits — it never opens the database, because
constructing a `Store` runs the whole schema and its migrations: writes against
the live WAL file, contending with the server for its lock, which a `Store` waits
for only five seconds before failing. It reads
`REVIEW_SECRET` straight out of the environment for the same kind of reason:
`server/config.ts` throws at import under `NODE_ENV=production` unless the whole
production environment is present, which is not a thing a one-off command should
depend on.

**What the link is worth.** Whoever holds it is the reviewer — it is a bearer
capability with nothing written down behind it. The link itself lasts fifteen
minutes unless `--minutes` says otherwise (an hour at most), and the page
trades it once, in a POST body, for a two-hour token that never appears in a
URL. Those two windows add up rather than overlap: a link spent in its last
second still buys a full sitting, so the worst case is the link's own life plus
two hours — three hours at the outside. Send it in a DM, not a channel. That
token is what every review call carries, and when it runs out the officer asks
for another link.

**The trust root is SSH, and the audit column says so.** `<who>` is typed by
whoever ran the command and lands in `submissions.reviewed_by`. Nothing
validates it. The person who can run this is the person with a shell on the box,
and that — not the string — is the authentication. Discord OAuth plus a role
check is the real answer, and it becomes worth its cost when more than about
three people review, or when reviewers change over time.

## The review page

`/review` is a second page out of the same build — `client/review/`, its own
Vite entry — and not a mode of the activity. It is opened in an ordinary
browser tab, outside Discord, by whoever the link was sent to.

**Two tabs, one sitting: Queue and Archive.** The archive browser is a second
screen of the same page rather than a page of its own, because a page of its own
would need its own link minted on the VPS and its own kind of token — two
credentials for one officer, expiring at different times. They are two ordinary
buttons over one body, switched the way the queue and a submission already are;
`aria-current` marks the one you are on rather than `role="tab"`, because a real
tablist comes with a keyboard contract and half a tablist reads worse to a
screen reader than two plain buttons. The queue is where the tool lands and
stays landing: a submission waiting on a decision is time-sensitive in a way a
typo in a title is not.

**The reviewer sees what they are judging.** The board is drawn by the same
`BoardRenderer` the game uses and the solve is stepped by `SolutionPlayer`,
which locks each stored placement into a board copy and clears full rows
itself — no engine, no second board renderer. Beside the goal sentence is the
list of clears the author's solve actually made, because that pairing is the
only check a sentence gets once submitted: nothing on the server parses it —
the clear requirement `GOAL_ENFORCEMENT` governs is read off the author's
solve, never off the words — and 64 of the archive's 138 goals are prose
anyway. The attack is labelled as the author's own solve rather than as a
target, since a community target is what a person really did — reachable and
beatable — where an archive target is the best line a pathfinder could find.

**The token is held in a variable and nowhere else** — never `localStorage`,
never `sessionStorage`, never a cookie. A cookie would manufacture CSRF in a
codebase that has no answer to one: there are no cookies anywhere here, no
`SameSite` configuration and no Origin check, and the only CORS is the public
archive's — `GET` only, under `/api/public`, with no credentials — which is
exactly why nothing needs a CSRF token today. Authentication is a header a
browser never attaches by itself, so a cross-site POST arrives unauthenticated
and Accept and Reject cannot be reached from another origin. The link is taken
out of the address bar with `replaceState` before the first request goes out,
and the page renders no outbound links at all, so the token never rides out in
a `Referer`. A refresh signs you out, which is the intended lifetime.

**Deploying it, and the upgrade order that matters,** are in
[DEPLOY.md](DEPLOY.md) — written for whoever is doing it on the VPS, including
an agent with a shell and no other context.

**Two things to check after a deploy**, because the ways this page goes wrong
are all silent successes — a 200 with the game on it:

```sh
curl -sI "$HOST/review/" | grep -i -e content-type -e x-frame-options
curl -s  "$HOST/review/" | grep -o '<title>[^<]*'   # Review queue — Daily Tetris
```

`dist` is gitignored, so the ordinary cause is a deploy that skipped `bun run
build`; the server says so at start-up when a page the build should have
produced is missing. The other cause is structural and is why the entry lives
at `client/review/index.html`: Hono's static middleware appends `index.html`
only for a directory and never tries `<path>.html`, so a flat `dist/review.html`
would fall through to the single-page fallback and answer `/review` with the
Tetris game. `tests/review-page.test.ts` builds both arrangements and drives
them.

## Deciding a submission

The page does this with two buttons. The same two routes, behind the review
token, for an officer with `curl`:

```sh
curl -sX POST "$HOST/api/review/submissions/7/accept" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"difficulty": 6, "note": "Lovely little opener."}'

curl -sX POST "$HOST/api/review/submissions/7/reject" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"note": "The solve does not fit this board — resubmit from the one you played."}'
```

**Both are terminal, and the second officer is told so.** `WHERE status =
'pending'` on the write is what makes that true rather than polite: two links can
be out at once and nothing coordinates them, so without it the second click
would overwrite the first one's note, rating and allocated id and still look
like a clean decision. A second attempt answers `409` naming who got there
first.

**Accept's note is optional; reject's is not.** "No" with no reason is the one
outcome nobody can act on. The note is kept with the submission and goes no
further: nothing tells the author they were turned down or shows them why, so
the officer has to. An acceptance needs no note because the puzzle turning up in
the archive is the message.

**The reviewer's difficulty is the one that counts**, and under full rotation it
routes: `dailyTierOf` reads it to pick which of the day's four a puzzle can be,
and `rushBand` to place it on the ladder. The author's own rating is kept beside
it as `claimed_difficulty` and is a hint, never a control — a self-rated field
that routed would hand the person being routed the switch.

**Accepting replays the stored solve first.** The row keeps the author's input
log next to the solution derived from it, and accepting re-runs that log against
the stored board and refuses unless the attack *and* the piece count still match
what is written down. That is the only thing standing between a stale log — play
the puzzle, paint one more cell, submit — and an archive entry whose target
nobody can reach and whose reveal plays a line that does not work. Nothing else
would catch it: the shape check does not look at solutions and says so.

**Accepted puzzles are ids 100000 and up, allocated at accept.** The club sheet
numbers past 150 and keeps allocating, so the band keeps the two allocators
from ever having to know about each other; the number comes from the current
maximum inside the same transaction as the write, so an id is never issued twice
and never reused. Do not renumber the sheet into the band — the archive refuses
to load at all if two puzzles claim one id, which is the loud version of a
failure that is otherwise silent and unrecoverable (the archive keys by id, so
one copy wins every lookup while both stay in the rotation, and `runs.puzzle_id`
has no foreign key to notice two puzzles' history merging).

**A puzzle becomes playable at the next restart or reload, not at accept.**
Accepting only decides the row; the running archive picks it up when it is
built again — when the server next starts, or when Discord's `/archive sync`
(without `dry_run`) asks it to reload in place (`POST /api/bot/reload-archive`),
which reads accepted puzzles exactly as a boot does. A reload serves a new id at
once, but today's tiers and rush pool are pinned to the pool they were dealt
from before the swap, so the puzzle joins the daily rotation from tomorrow and
a day is never re-dealt underneath the players holding its prompt. The startup
banner says how many of the puzzles came from players, and a reload's log line
names every id it added, so a restart or reload that did not pick one up does
not look like one that did.

**Growing the archive does not move a day anybody has played.** It moves almost
every one of them in the raw derivation — one extra easy-band puzzle re-deals
the easy puzzle for most days ever played, and one extra rush-eligible puzzle
moves 38 of the 40 slots in every stack. `day_puzzles` and `day_rush` are what
hold history still: a day is derived once, the first time anybody asks, and
written down. Days that have not arrived yet are deliberately not written down,
and that floating edge is what "joins the rotation" means.
Pinned by `tests/review-decide.test.ts`, which accepts a submission, restarts,
and checks every finished day and every pinned rush pool against what they were.

## Correcting a puzzle

A puzzle already in the archive can have its metadata fixed, and the fix
survives the next `bun run puzzles`.

**The Archive tab does this.** Every puzzle in one scrolling list — searchable
by title, author or number, showing where each came from and which have been
corrected — and beside it a form for the five fields. Each field that a
correction has changed shows what its source says underneath, with a Revert of
its own; `Revert all` puts the whole puzzle back. The list scrolls inside its own
card rather than growing the page, which is not a detail: 138 rows is three
screens, and a list that pushes the form off the bottom makes the officer scroll
away from the thing they are editing to pick the thing they are editing.
`tests/review-archive.test.ts` drives all of it, including that the form posts
only the fields that actually moved — a body of all five would record a
correction on four nobody touched, and every one of them would stop tracking the
club's sheet from then on.

The same three routes, behind the same token, for an officer with `curl`:

```sh
curl -s "$HOST/api/review/puzzles" -H "Authorization: Bearer $TOKEN"

curl -sX PATCH "$HOST/api/review/puzzles/12" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"title": "Tuck the T", "difficulty": 9}'

# Put one field back to what its source says, leaving the rest of the correction.
curl -sX PATCH "$HOST/api/review/puzzles/12" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"title": null}'

# Put all of them back.
curl -sX DELETE "$HOST/api/review/puzzles/12/override" \
  -H "Authorization: Bearer $TOKEN"
```

**Editing `data/puzzles.json` is the fix that does not work.** That file is
generated wholesale from the club's CSVs, so an edit to it is gone at the next
rebuild with nothing anywhere to say it ever happened. Corrections are rows in
`puzzle_overrides` instead, and `PuzzleArchive.load` lays them over the rebuilt
file — the file is the *source*, never the last word.

**One mechanism, both sources.** Accepted player puzzles are rows in the same
database and could have been UPDATEd in place; they are not, because a
correction written one way for the club's puzzles and another way for players'
is two things to keep in step. The same PATCH corrects either.

**Five fields: title, author, goal, difficulty, set.** Board, queue, hold,
target and solution are what a puzzle *is*, and a run is filed against a
`puzzle_id` with no record of the board it was played on — so editing one would
silently invalidate every leaderboard row standing against that puzzle and every
past day that dealt it. A body naming one of them is refused rather than ignored,
because a `200` to somebody who thinks they have just fixed a board is worse than
a `400`. The five that are allowed cannot change what a solve was worth.

**A field nobody names is left alone, and `null` reverts that one field.** So a
title can be fixed without saying anything about the difficulty, and put back
without disturbing it. `DELETE` reverts the lot; it is one row, and it is
idempotent — reverting a puzzle that has no correction is a `200`, and only a
puzzle that does not exist is a `404`.

**Correcting a difficulty moves the rotation, forwards only.** `dailyTierOf`
reads it, `byTier` partitions the archive with it, and the daily rotation is an
index into those pools derived from their size — so re-rating one puzzle out of
the easy band changes which easy puzzle a future day deals. Days already played
are pinned in `day_puzzles` and do not move, which is the same protection an
accepted puzzle relies on. `tests/puzzle-override.test.ts` proves it, with a
control showing the untouched derivation really did shift.

**A correction reaches players at the next restart or reload**, like an
accepted puzzle and by the same path: `PuzzleArchive.load` lays every
correction on whenever it builds the archive, at boot and at the in-place
reload an `/archive sync` asks for. A reload holds back only a puzzle whose
board, queue, hold, target or requirement changed, and a correction can touch
none of them. The list and PATCH responses are computed from the source plus
the row on file rather than read off the running archive, so the officer sees
the result of their own correction immediately and it is the same thing the
next boot or reload will serve.

**A correction the server cannot use is ignored, not fatal.** Every rule is
enforced on the write — the same title, goal and difficulty rules a submission
is held to — because `PuzzleArchive.load` runs at module scope and throws, and a
rule enforced only at the merge would take the whole server down for every
player over one typo. The merge is defensive anyway: a row that could only have
been hand-edited is dropped whole, logged with the `DELETE` that clears it, and
the puzzle is served exactly as its source has it.

**`updated_by` is the review grant's subject**, which is an attribution the
operator typed and not an identity — worth what `submissions.reviewed_by` is
worth, and for the same reason.

### When a goal asks for a spin that clears no lines

One puzzle does. #123 "style" reads *"Perform 3 Spins"*, and its own answer
spins three times — but one of those spins clears nothing, and for a long time
the game had no name for that, so only two of the three were ever counted.

A spin with no line clear is its own clear now, and it counts toward a
requirement only for the puzzle ids in
`PUZZLES_REQUIRING_A_SPIN_WITHOUT_LINES` (`shared/puzzle.ts`). Everywhere else
it is ignored, deliberately: 43 of the 138 answers the game serves happen to
contain one — 47 across all 153 rows of the tracked archive — and deriving them
all would have made every one of those puzzles stricter for a spin its maker
never asked for.

Adding a puzzle is one id in that set, then `bun run rederive-clears --write` to
correct what is stored. The rule is in code; the requirement is written down in
three places — `data/puzzles.json`, the tracked archive's row, and this box's
untracked `data/solutions.json` — and none of them changes until something
replays the puzzle's blueprint through the current engine. That command is the
something: it needs no spreadsheet, and it refuses to write if the replay comes
back as a different answer rather than a renamed one.

`bun run sync-archive` is *not* that something, though it looks like it: it
writes `daily.sqlite` and never `data/puzzles.json`, which is the file an
unpublished puzzle is served from. Correcting one store and not the other is the
harmful half — a requirement the stored answer cannot meet is dropped by
`withoutUnmeetableClears`, and the puzzle is then served on attack alone.

Like a correction, the flag survives `bun run puzzles`, and for the same reason:
it was never in the generated file.

## Placing a piece

**Only a hard drop places a piece.** There is no lock delay and no limit on
moves or rotations: gravity is zero, so a piece stays exactly where it is put,
for as long as it is left there, and soft drop seats it against the stack
without committing it. A puzzle is a placement problem, and a timer that took
the piece out of the player's hands after a fixed number of frames was a
reaction test hidden inside one ([#8](https://github.com/tetrisuci/BaronChairStair/issues/8)).

This is one config, shared: the browser plays under it and the server replays
every submitted log under it, so the two cannot disagree about when a piece
went down.

## Controls

Fully rebindable, with TETR.IO handling: DAS, ARR, DCD, SDF, safe lock, DAS
cancel, 20G movement, and initial rotation/hold. Lock delay is absent rather
than configurable — see above. Settings are stored locally and
mirrored to the player's Discord account, so they follow them to another device.
One switch is not a setting in that sense: *Hide me on db.tetrisatuci.org* lives on
the server alone, and Reset does not touch it (see above).

**Timings are in milliseconds**, matching the club's own board and every
handling guide worth reading. The engine works in 60Hz frames, and the
conversion happens in exactly one place — inside the engine factory — so a
duration is never accidentally read as a frame count. It is not rounded to whole
frames either: a DAS of 103ms really is 103ms. SDF stays a multiplier, because
it is a speed rather than a time.

Defaults: arrows to move and soft drop, space to hard drop, `Z`/`X` to rotate,
`A` for 180, `C` to hold, `R` to restart, `S` to skip in a rush, `Esc` for
settings.

### Pointing and touching

The board speaks the same language to a mouse and a finger — tap to rotate
clockwise, **drag the piece to a square and let go to place it there**, press
and hold to swap into hold. A drag is not a teleport: letting go commits the
keys that put the piece on the square you saw, so the server replays a dragged
placement exactly like a typed one, and a square reachable only by a kick is
placed with the kick that reaches it — the spin credit follows the route, not
the finger.

On iPhone, the board keeps the system's magnified touch loupe from covering a
tap-and-hold, while the game's own hold-to-swap remains available. If the
browser or app interrupts a drag, the preview is canceled and the next touch
starts a fresh gesture; restarting or reopening a puzzle also clears any old
contact state.

A kick or tuck reaches its seat by descending mid-route, and the drag
delivers that descent at whatever rate the slider sets (`Settings > sdf`): the
key stays down for as many frames as the drop needs, so at the default
instant setting it costs one frame and at a slow one it costs proportionally
more — the piece takes its time, and the kicks fire once it has arrived. The
keyboard reaches every seat at any setting, and so does the drag, with one
known exception: a square whose only parking height is partway down a fall —
parkable mid-descent only on a slider slower than instant — cannot be
dragged there yet, because the search has no mid-air parking spots. It shows
dashed.

Spins work the same way: tap first to set the rotation — twice for a TSD —
then drag to the slot, and the engine credits what the route earned. While a
drag is under way the piece shows where it would land: a solid outline on a
square it can reach, dashed where nothing lands.

A finger is wider than a square, so a touch **carries the piece**. A drag
anchors at the piece — wherever it is, a seat a previous release left it on
included — and never snaps to the finger: the finger's travel moves the
piece, about one and a half squares per finger square on *both* axes, so the
floor seats come to a finger parked anywhere and no column needs a precise
stroke. The travel is amplified in whole squares measured from where the
finger pressed, so no square on the way is skipped and a round trip — wander
off and come back — lands the piece exactly where it was. The travel is
virtual: a drag may leave the card without ending, and while the piece is
carried past an edge the preview drops until the finger brings it back. A
placement can be finished a stroke at a time — move part way, release, press
again wherever the finger lands, and carry on from where the piece waits.

Letting go on the board starts a short **rest**, and the rest is the point of
it: a placement that fits waits about three quarters of a second before it
locks, with a ring filling around the seat as it waits, so a release you did
not mean is one you can take back. Two things own that window. It is the time
your hand spends **off** the piece: put a finger back down and the wait holds
its seat without counting, and the last lift starts it over — a placement can
never lock out from under the hand that was arranging it, and the gesture that
follows is about the piece you were touching. And every key takes it
back: the keyboard plays the physical piece, so a press during the wait
cancels it — ring, seat and all — and acts on the piece itself, wherever it
actually is. The rest counts
on the clock like any other placement, so in a ranked rush or a duel a
pointer player pays it and a keyboard hard-drop does not; a **flick** is how
a pointer player skips it. A seat that does not fit **parks** exactly as shown
— the dashed preview stays, drawn over the stack it overlaps, nothing is
spent, and the next drag starts from that seat; past the board's edge, the
piece resets to falling.

A fast, clean **swipe down** skips the rest: a stroke that dives — every
movement deeper (a square's truncation wobble is noise, not steering), the
whole swipe judged by its angle on the lift, about thirty degrees off vertical
is a drop and a wider diagonal is steering — hard-drops **the seat the stroke
began on** to rest and locks it at once. The slam is one command, not a drag
plus a drop: its target is fixed where the piece was shown when the dive
started, and the preview following the finger afterwards does not move it.
The stroke may begin anywhere the finger has been still:
the drag's first movement, or a fresh descent after a beat of stillness — a
short one, measured by the piece, so a resting finger's jitter that leaves the
preview where it is counts as stillness and a move the player can see does
not. That beat ends a stroke as well as separating two: a finger that stops
diving for longer than the beat has stopped swiping, whatever the stroke armed
on the way down, and its release settles instead — the seated piece is where
the player left it. A dive flowed straight out of positioning, with no pause,
is only carrying. A stroke whose seat is off the board is not a slam at all: the seat is
where the piece would be shown, and past an edge nothing is shown — the
gesture has no target, and the release resets the piece to falling exactly
as a drag released off the board does.

A keyboard reaches the same seats, and it never plays the arrangement: a
hard drop during the wait cancels it and hard-drops the physical piece from
where it actually is — spawn, usually — and a rotate key turns that piece
there. The player with hands on the keys is looking at the piece, so the keys
act on the piece. Tap to rotate and press-and-hold keep their
meaning: only a drag carries. A mouse gets every gesture a finger does — the slam, the rest and the
shadow-anchored grab included — carrying 1:1 where a touch carries at the
amplified rate above; a touch-capable laptop is a mouse for these purposes.

Fingers also come in chords: a quick **tap of two fingers undoes the last
placement** and a **tap of three redoes it**. The chord counts simultaneous
fingers, not successive taps, and it stays out of the one-finger game's way —
a drag or a hold voids any chord it was counted in, and fingers resting
together do not read as a long-press. Four or more fingers is a palm, not a
command.

The same actions have buttons: undo and redo sit in the Progress panel, and
hold has its key. Pointers and keys share one log, so an undo takes back a
dragged placement exactly like a pressed one. A take-back leaves the piece
at the rotation the placement locked: the dashed preview and the physical
piece agree from the moment of the undo, and the next rotation tap turns
both normally.

Below tablet width the play screen is **one board with one column beside
it**: hold, progress, goal and the queue stack into a slim strip on the
right, and the board takes every row the two desktop rails would have
occupied — a square window gets it too, because its spare width is exactly
what the column spends. The queue is the one panel allowed to want more: it
runs downward at a row per piece, fills every row the column can spare, and
shows the puzzle's whole order — a seventy-piece queue included — scrolling
only when the window cannot afford it all at once. On a phone the column is
compressed to what a glance needs: panels lose their desktop padding, the
attack meter lives inside the goal panel it is progress toward, and the undo
and redo buttons leave the column entirely — the two- and three-finger taps
and the keyboard keys are the same `stepHistory` path, and a row of buttons
is a row of board. The cell is roughly three times the size it was when the
panels sat above and below — the measure that matters at finger width. When
the run ends, the verdict and the leaderboard want width, so the narrow
screen falls back to the older banded layout for the read.

## Look and feel

The palette, the type, and the shapes come from
[tetrisatuci.org](https://tetrisatuci.org): sun-yellow ground, plum ink, cream
cards, and the club's own seven piece colours. Two rules hold it together —
shadows are hard offsets rather than blurs, so the interface stacks like
stickers on paper, and the corner radius is small and constant.

Fonts are **self-hosted** in `client/public/fonts/`. A Discord activity runs in
a sandboxed iframe that cannot reach `fonts.googleapis.com`, so Archivo (the
heavy display face) and DM Mono (everything numeric) ship with the bundle. Both
are SIL Open Font Licence.

## Regenerating the puzzle data

`data/puzzles.json` is committed, so a checkout runs without the spreadsheet.
`data/solutions.json` is not, but a checkout is not short of answers: every
one is committed in the tracked archive, `data/archive/puzzles.sqlite`, and
the server falls back to those for any puzzle this box has no answer of its
own for — matched by shape rather than id (`server/archive-solutions.ts`). The
club decided the answers are public, and `/api/public` serves each published
puzzle's. The startup log says how many puzzles have an answer. Regenerate
`data/solutions.json` with `bun run puzzles` against the club's archive.
When the archive gains puzzles, re-export the two sheets as CSV into the
repository root's `tmp/` — `../tmp` from `activity/`, which is where the build
looks unless given `--archive <dir>` — and run:

```sh
bun run puzzles
```

It reports how many puzzles built, how far the replayed clears agree with the
authors' own descriptions, and every entry it had to skip with the reason. At
the archive's last sync 153 built and three were skipped: #13 and #149 each
have a step no legal movement can reach, and #58's answer replays but sends no
attack, so there is nothing to score it against. All three are archive-side
problems, not decoder bugs — `tools/inspect-puzzle.ts` shows the working. The
committed `data/puzzles.json` is older: 138, cut from an export that ended at
#140.
