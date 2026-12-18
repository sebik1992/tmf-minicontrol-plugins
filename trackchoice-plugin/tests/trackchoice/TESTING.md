# trackchoice – test guide

## 1. Automated tests (no game server needed)

From the MINIcontrol root, with `tests/trackchoice/` copied in:

```bash
node --import tsx --test --test-concurrency=1 tests/trackchoice/*.test.ts
```

- `unit.test.ts`: selection rules, fallback tiers, vote locking and tie-breaks, TMX URL building, time formatting.
- `flow.test.ts`: full run against a mocked TmForever server and mocked TMX, using the real Twing templates
  and the core TmForever manialink converter: start → prepare → restart (no vote) → vote → reveal →
  AddChallenge/ChooseNextChallenge → cleanup → short and zero podium → fallback → preview → stop.
  Every rendered manialink is written to `tests/trackchoice/out/` so you can inspect it.

Expected: `# pass 40`, `# fail 0` (about 25 s, because the flow test uses real timers).

## 2. On a real TmForever server

Run with `DEBUG=true` to see `[trackchoice]` lines (tiers picked, rejects, prepared tracks).

| # | Do | Expect |
|---|---|---|
| 1 | `//trackchoice start old` | Chat "Track choice started…". `//trackchoice status` shows prepared 3 after a few seconds. |
| 2 | `//trackchoice preview` | Panel with 3 cards and a countdown, only you see it. Thumbnails load (if not: is port 8077 open? Is the URL in the log line `[trackchoice] thumbnails served at …` reachable from a player PC? Set `trackchoice.imageUrl` if the IP is wrong). Each card shows the TMX difficulty (Beginner/Intermediate/Expert/Lunatic). Clicking VOTE marks that card green ("YOUR VOTE"); clicking another card moves your vote there (chat: "Vote changed to …"). Every card shows its current vote count in the top-right corner, updated about once a second for all players. Cards without an image have an environment-coloured background. Nothing is added to the map list. |
| 3 | Let the map end (first map after start) | The podium may still be the old length, so the vote is shortened (or a random pick if under 3 s). |
| 4 | Next map end | Podium ~23 s: vote shows after 2 s, 15 s timer, results, chat "Next track: …", map switches ~5 s later. The winner is the one with most votes. A draw is decided at random among the tied tracks (chat says "draw – random pick among N tracks"), and with no votes a random card wins. |
| 5 | Vote with 2+ players | Counts hidden until the end. Each player can vote once. A late joiner sees the panel. Players who hid the HUD still see it. |
| 6 | `/addqueue` a map while running | Chat says jukebox wishes are on hold. The wish stays in `/jb`. After `//trackchoice stop` the jukebox plays it at the next map end. |
| 7 | Map restart (`//res` / vote restart) | No vote at that podium. |
| 8 | Modes: switch TA → Rounds (`//mode`) | A vote at the end of every challenge in each mode. |
| 8b | **Cup mode**, let a map finish its rounds | The game stops before loading the next map, the vote runs the full 15 s, results show, then the next map loads. Server log shows `flow transition seen: …` lines and `releasing held transition … (vote done)`. **Please send me those `flow transition seen` lines.** They're the transition names TmForever uses, which aren't documented anywhere. |
| 8c | Timer, normal podium **and Cup map change** | The bar under the title shrinks every second, turns red for the last 5 s, then shows "NEXT: … loading in Ns". In Cup it must count down too (not stay at 15 s and jump to 0). |
| 8g | **Forced skip** (`//skip` or a vote skip early in a map) | Cards show their images (TMX screenshot first, else the in-game thumbnail). If one fails, it shows the environment colour, never black. |
| 8d | Tags | Each card shows the TMX tags in small grey text, e.g. `Maze/Offroad`. |
| 8e | Selection bias | Over many maps with phrase `*`: Stadium appears, but clearly less often than other environments. Tracks that just lost a vote rarely come back in the next vote, more often a few votes later. |
| 8f | Shutdown | With a vote running between Cup maps, stop MINIcontrol (`docker stop` / Ctrl+C). The server must continue to the next map by itself. After restart, the log must not show "owned by another connection". |
| 9 | `//trackchoice start "cold shore" tmnf` | Only Stadium (TMNF-X) tracks. Phrase/site change chat. |
| 10 | Phrase with no matches, e.g. `zzzqx` | Random vanilla tracks are offered (still AT < 1:15, no Unlimiter, no Highlands/NewSnow). |
| 11 | Check offered tracks on TMX | Race, vanilla env + car, AT < 1:15, no "Built with TMUnlimiter". |
| 12 | `//trackchoice stop` | ChatTime back to the old value (`//call GetChatTime`). Jukebox works again. Leftover candidate files removed from `Tracks/tmx/trackchoice/` (local server). |
