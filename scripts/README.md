# Scripts
One-off scripts for testing out behavior outside of the screeps environment.

These should be executed from the root directory.

`auth_codes.json`: A JSON object containing auth codes for interacting with the Screeps HTTP endpoints
`base_mapping.js`: Performs base planning for a given room

## Screeps API and room history

Node scripts for pulling data from the official server and digging through room history.
The live ones use the token in `screeps.json` (the `main` entry). Downloading history needs no token.

### Live data

| Script | What it does |
|---|---|
| `fetch-me.js` | Account: username, GCL, CPU per shard, owned rooms, code branches. |
| `fetch-room.js <room> [--shard]` | Controller (owner, reservation, safe mode), sources, mineral, objects by owner, room status. `--energy`: containers/storage near sources, dropped energy, our creeps. `--walls`: constructed walls by edge. `--neighbors`: status of the four adjacent rooms. `--save <file>` keeps the raw response; `--file <file>` reads one instead of fetching. |
| `fetch-memory.js [path] [--shard] [--out file]` | Memory (or e.g. `rooms.W1N1`), with the tick it was read at. |
| `fetch-history.js <room> (<from> <to> \| --last <ticks>) [--shard] [--out dir]` | Downloads 100-tick history chunks, by default into `data/recordings/history/<shard>/<room>/` (git-ignored). Skips chunks already there; lists missing (404) and failed ones. History goes back about 36 hours, and the newest chunk is 1-2 chunks behind the current tick. |
| `list-events.js [--shard] [--room] [--directive] [--kind] [--limit] [--json]` | The bot's event journal (attacks, defenses, claims) from memory segment 90, newest last. See [docs/EVENT_JOURNAL.md](../docs/EVENT_JOURNAL.md). |
| `capture-event.js <directive> [--shard]`, or `--room <room> --from <tick> --to <tick> [--base] [--kind] [--task]` | Saves one event to `data/recordings/events/<shard>/<date>_<room>_<kind>[_<id>]/`: history for the target, the base and every room the creeps passed through, terrain, the directive, its journal events and reports. |
| `record-history.js <link \| room> [...] [--tick] [--before 500] [--after 1500] [--follow]` | Records history from a screeps.com link such as `https://screeps.com/a/#!/history/shard1/W12S15?t=75251900` (or a room name with `--shard`/`--tick`) into `data/recordings/events/<shard>/<date>_<room>_history_t<tick>/`, with reports and a replay page. Without a tick, the latest ticks. `--follow` adds the rooms our creeps there came from and went to. Main server only, not Season. |
| `build-replay.js <event folder> [--from] [--to]` | Writes `replay.html` into a captured event folder: every captured room on one map, played tick by tick, with key moments (deaths, structures destroyed, controller changes, journal events) on the timeline. Opens straight from disk. `capture-event.js` runs it for you. |

### Analyzing history

Each takes a folder of chunks, or a room name for the default download folder, plus optional
`--shard`, `--from <tick>` and `--to <tick>`.

| Script | What it shows |
|---|---|
| `history-timeline.js` | Hostiles entering and what they hit, deaths, structures lost, controller and safe-mode changes, tower actions, gaps in the data. |
| `history-snapshots.js [--step 100]` | Room state every N ticks: towers, spawns, storage, extensions, controller and safe mode, our creeps by task, hostile count. |
| `history-attack.js` | For a room we attacked: our creeps (body, time in room, hits, actions), enemy structures and damage, tower shots, controller, enemy combat creeps. |
| `history-energy.js` | Energy harvested and upgraded per tick, then estimated spending by spawn task, build, repair target, upgrade, towers and remote hauling. |
| `history-sources.js` | Per source: energy left unharvested at each regeneration and ticks with no miner next to it. |
| `history-haulers.js` | Hauler idle ticks (empty vs. loaded), container withdrawals by task, dropped-energy decay, container levels every 500 ticks. |

Example: what happened in W11S14 over the last 2000 ticks:

```
node scripts/fetch-history.js W11S14 --shard shard1 --last 2000
node scripts/history-timeline.js W11S14 --shard shard1
```

### Shared code

- `lib/screeps-api.js`: `get(endpoint, params)` with the token and rate-limit retries,
  `getMemory`, `getTime`, `myUserId()` (from `SCREEPS_USER_ID`, else cached in `scripts/.cache/`,
  else the API) and room-name helpers.
- `lib/download.js`: `downloadChunks({ shard, room, from, to, out })`, used by `fetch-history.js`
  and `capture-event.js`. A 404 counts as missing, not failed.
- `lib/journal.js`: `getJournal(shard)` reads the journal segment plus `Memory.journal.pending`.
- `lib/history.js`: `replay(dir)` rebuilds the room tick by tick and reports what changed
  (`before`/`after`/`diff`) on each tick. It treats objects missing from a chunk's first tick as
  gone, except ones the server re-sends a few ticks later. See the history notes in
  [docs/ROOM_REPLAY.md](../docs/ROOM_REPLAY.md).
