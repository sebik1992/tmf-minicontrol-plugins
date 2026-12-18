# trackchoice – vote for the next TMX track (MINIcontrol, TmForever)

At the end of every map the podium shows 3 TMX tracks (image, name, author, difficulty, environment,
author time, TMX tags in small grey text) with a 15 s countdown bar and a VOTE button each. Every player (spectators too) gets one
vote and can change it (click another card) until the timer runs out; the chosen card is marked
"YOUR VOTE". The current vote count of every card is shown live (refreshed with the timer, once per
second at most). Cards without an image get a flat background tinted by environment (Bay navy, Coast
olive, Island yellow, Desert orange, Rally dark green, Snow white, Stadium gray). When the timer ends the counts are revealed (a draw, or no votes at all, is decided at
random among the leading tracks), the winner is added to the map
list and set as next challenge, and ~5 s later the server loads it. Works in every TmForever game
mode (Rounds, TimeAttack, Team, Laps, Cup, Stunts). In Cup mode, where the server goes to the next map
without a podium, the map change is held until the vote is done (see "Holding the map change").

## Install

Copy this folder to `userdata/plugins/trackchoice/` (the folder name is the plugin name) and restart
MINIcontrol. It only loads on TmForever servers (`depends: ["game:TmForever"]`).

## Commands (admin)

| Command | |
|---|---|
| `//trackchoice start <name> [tmuf\|tmnf\|tmo\|tms\|tmn]` | Start (or change phrase/site while running). Site defaults to `tmuf`. Quote phrases with spaces: `"cold shore"`. Use `*` for no phrase. |
| `//trackchoice stop` | Stop; restores the podium time (ChatTime) and the jukebox. |
| `//trackchoice status` | Phrase, site, pool size, prepared candidates, tracks played this session. |
| `//trackchoice preview` | Shows the vote UI to you only, with the prepared candidates. Installs nothing. |

## Selection rules

Hard (never broken): Race type · vanilla environment **and** car (no Highlands / NewSnow, also for
envimixes) · not built with TMUnlimiter · author time **< 1:15** · not played since the controller
started (RAM only) · the file is downloaded and re-checked with `GetChallengeInfo` before it is offered.

Soft criteria are tiers, tried in order: phrase (case-insensitive substring) with AT 15–45 s → phrase
with AT 10–60 s → phrase with any AT < 1:15 → random tracks without the phrase (same AT order).

The 3 cards are picked one after another:

1. **Three different environments:** each card comes from the best tier that has an environment not
   in the vote yet, going down through all tiers (phrase tiers first, then random tracks). Only when no
   tier has a new environment (e.g. TMNF-X: Stadium only) does an environment repeat, from the best tier.
   When the phrase tracks cover fewer than 3 environments, more phrase pages and then random samples are
   fetched, so a third environment is available.
2. **Environment first, then a track:** an environment's chance grows with the tracks it has in the
   running: its weight is (sum of its track weights) ^ `trackchoice.envPoolWeight` (default 0.5, the
   square root; 0 = every environment equal, 1 = every track equal). Stadium is a further 3× less likely
   (`trackchoice.stadiumBias` = 3). Then a track of that environment is drawn. Example, "ccp" on TMUF-X:
   the only Desert track gets ~9 % of first cards (15.8 % with 0), each of the 10 Snow tracks ~2.7 % (1.6 %).
3. **At most one Stadium card per vote**, unless nothing but Stadium is left (e.g. a Nations server).
4. **Recently not chosen:** tracks that were offered in a vote but lost get weight 0.25 for the next vote,
   recovering linearly to normal over 4 votes (`trackchoice.loserPenalty`, `trackchoice.loserRecovery`).
   Losing again restarts it. RAM only, like the played list.

Example: the best tier has only Bay and Stadium tracks left, and a Coast track sits one tier down →
Bay / Stadium / Coast. Without that Coast track → Bay / Stadium / Bay.

**TMX queries are kept to a minimum.** The phrase search (`trackchoice.searchPages` = 5 pages of 100) runs
once per phrase and is kept for the whole session; the next pages are fetched only when fewer than 3
unplayed phrase tracks are left. Random samples (`trackchoice.randomPages`) are fetched only when the
phrase can't fill a vote. Apart from that, each vote downloads its 3 tracks and their images.

**About the phrase:** TMX's `name` search matches whole words only (`old` finds "Old Town" but not
"COLD SHORE"). The plugin re-checks names as substrings, and adds such infix matches when it does fetch
random samples.

## How it hooks into the server

- **Shutdown safety:** MINIcontrol exits on Ctrl+C / `docker stop` / `//shutdown` without unloading plugins, and a
  dedicated server can stay stuck if the controller owning flow control disappears (reported on tm-forum). The plugin
  therefore releases the flow (and restores ChatTime) itself on SIGINT/SIGTERM/exit, and at startup warns in the log if
  flow control is still owned by another connection (restart the dedicated server in that case).
  A hard crash (kill -9, power loss) can still leave it stuck.
- **Timer:** the countdown strip is sent to each player by login, like the vote panels. Public broadcasts did not reach
  players while the game was held between Cup maps.
- **Holding the map change (manual flow control):** `start` turns on TmForever's manual flow control
  (`ManualFlowControlEnable`). The server then waits at each game-state transition until the controller
  says go. The plugin lets every transition through at once, except the one that leaves a finished map
  while its vote is still running: that one is held until the results have been shown, then released.
  Transitions into the podium are never held. This is what makes Cup mode work, and it also stretches a
  podium that is too short (e.g. the first map after `start`). Safety nets: a held transition is released
  after vote + reveal + 20 s whatever happens, on `stop`, and on unload. Turn it off with
  `trackchoice.flowControl` = false; Cup maps then get a random pick from the 3 candidates instead of a vote.
  The transition names aren't documented, so each distinct one is logged once as
  `[trackchoice] flow transition seen: …`.
- **Podium length:** `start` sets ChatTime to `showDelay + voteSeconds + revealSeconds + 1.5 s` (default 23.5 s); `stop` restores the old value.
  If the podium is shorter (e.g. the first map after `start`), the vote is shortened. Below 3 s a candidate is picked at random.
- **Jukebox:** while running, the jukebox's end-of-map handler is detached, so queued wishes wait and are kept.
  `stop` re-attaches it.
- **Files:** tracks go to `<Tracks>/tmx/trackchoice/<site>_<id>.Challenge.Gbx`. The winner stays in the map list.
  Losing candidates are deleted, but only when the controller can access the Tracks folder directly; on remote servers the files are left and get overwritten.
- **Restart:** a map restart (`RestartChallenge`) shows no vote.

## Settings (`//settings`)

`trackchoice.voteSeconds` (15), `revealSeconds` (5), `showDelay` (2), `maxAuthorTime` (75, exclusive),
`preferredMin/Max` (15/45), `relaxedMin/Max` (10/60), `searchPages` (5 × 100 phrase results),
`randomPages` (3 random samples, only when the phrase runs dry), `stadiumBias` (3), `envPoolWeight` (0.5), `loserPenalty` (0.25), `loserRecovery` (4),
`imageSource` (`thumbnail` = in-game track thumbnail, or `screenshot` =
TMX screenshot; each falls back to the other), `imagePort` (8077), `imageUrl` (empty = auto), `flowControl` (true).

## Thumbnails (image server)

Image priority per card: **1) TMX screenshot → 2) in-game thumbnail from the track file → 3) flat
environment tint** (`trackchoice.imageSource` = `screenshot`, the default; `thumbnail` swaps 1 and 2).
The tint is always drawn underneath, so a card whose image fails to load shows its environment colour
instead of black.

The TmForever client can't load TMX images directly (TMX is https-only, and the client needs a plain
`http://…/name.jpg` URL), so the plugin downloads each candidate's image while preparing candidates and
serves it from a small built-in HTTP server: `http://<server-ip>:8077/trackchoice/<site>_<id>_<s|t>.jpg`.
Only the current candidates' images (and image-test images) are served. tmx4ml
(github.com/mamg22/tmx4ml) solves the same problem the same way.

- **Preloading:** as soon as the next vote's candidates are ready (early in the map), every player gets a tiny,
  practically invisible page with the 3 images, so their game downloads them while racing. Without this, a forced
  map skip left the cards black: the game goes straight into the map change and doesn't fetch images there.
- **Redraw after download:** live test (Dec 2026): the game downloads a new image when a page first shows it but
  leaves that box empty; the image appears once the page is sent again. So during a vote, each time the image server
  hands a card image to a game, all panels are sent again 1.5 s later, and also 3 s and 8 s after the vote opens.
- **Open TCP port 8077** (or the port you set in `trackchoice.imagePort`) on the machine running MINIcontrol, in its firewall
  and in Docker (`ports: - "8077:8077"` on the MINIcontrol container).
- The URL uses the dedicated server's published IP (`GetSystemInfo`) by default. If MINIcontrol runs on another
  machine, behind NAT or behind a reverse proxy, set `trackchoice.imageUrl` to the address players can reach,
  e.g. `http://203.0.113.5:8077/` or `http://tm.example.org/tcimg/`.
- `trackchoice.imagePort` = 0 turns images off (cards show the environment tint).

### If images don't show

Cards then show the environment colour. Check that players can open
`http://<imageUrl>/trackchoice/...jpg` (the URL is printed in the log at start): TCP port 8077 open in the firewall and
published in Docker, and `trackchoice.imageUrl` set if MINIcontrol is behind NAT or on another machine.
`//trackchoice status` shows which image each prepared card uses.

