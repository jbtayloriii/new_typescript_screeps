# Event journal and event capture

The bot keeps a short journal of major events, meaning attacks, defenses, claims and power harvests. Scripts use it to
find the ticks to pull room history for, and save each event as a folder that still works after
the server drops the history. Related: [ROOM_REPLAY.md](ROOM_REPLAY.md) (history format and the
planned flight recorder).

## In the game: the journal ([src/journal/](../src/journal/))

Events are queued in `Memory.journal.pending` and moved into **memory segment 90** at the end of
the tick once it's loaded (`flushJournal` in `main.ts`). The segment keeps the newest 300 events
(at most 90 KB). Segments 50–89 stay free for the flight recorder.

| Event | Recorded by | When |
| --- | --- | --- |
| `directiveCreated` | `DirectiveStore.add` | An attack, defend, escort, claim or powerHarvest directive is created (planner, flag or console) |
| `directiveEnded` | `DirectiveStore.end` | It finishes or is cancelled, with the reason |
| `claimPhase` | `DirectiveStore.update` | A claim changes phase (scouting → evaluating → claiming → building → incubating) |
| `powerBankBroken` | `DirectiveStore.update` | A power harvest broke its bank, with the power that dropped. Its `directiveEnded` says how much got home |
| `squadEngage` | `squadTask.decide` | The squad leaves the rally point (home defense: the first defender spawns) |
| `squadRetreat` / `squadRecover` | `squadTask.decide` | Below the retreat threshold / healed and going back in |
| `squadRecall` | `squadTask.decide` | Called back from the field, for example by the target's safe mode |
| `squadArrived` | `squadTask.decide` | The first member reaches the target room. Members get `memory.arrived` so it's recorded once |
| `hostileSafeMode` | `Headquarters` | Intel shows a new safe mode in a room a military directive targets |
| `safeModeActivated` | `executeIntents` | We activated safe mode |
| `structureLost` | `Headquarters` | One of our structures is destroyed while a base defends its own room (from the room's event log) |
| `baseLost` | `Headquarters.setUpBases` | A base's controller is no longer ours (downgraded or attacked), so the base is removed |

Each event is `{ tick, kind, room, directive?, base?, task?, note? }`. `task` is the squad's task
name; its creeps are named `<task>_<spawn tick>_<n>`. Pure code returns events as `recordEvent`
intents, and `executeIntents` queues them.

In the console: `cmd.journal()` shows the last 20 events, and `cmd.journal(50, 'W12S15')` the last 50 for one room.

## On my machine: listing and capturing

```
node scripts/list-events.js --shard shard1                 # the journal, newest last
node scripts/list-events.js --shard shard1 --room W12S15 --kind squad
node scripts/capture-event.js d42 --shard shard1           # one directive
node scripts/capture-event.js --shard shard1 --room W12S15 --from 75251500 --to 75253400 \
    --base W11S14 --kind attack --task W11S14_squad_46     # by hand, without a journal
```

For a moment you found in the website's history view, without a directive:
`node scripts/record-history.js 'https://screeps.com/a/#!/history/shard1/W12S15?t=75251900'`
records 500 ticks before and 1,500 after that tick the same way (`--follow` to follow our creeps).

`capture-event.js` works out the ticks from the directive (`createdAt` to `endedAt` or now, plus
200 ticks either side). Finished directives are deleted from Memory after 5,000 ticks, so after
that it uses the journal instead. It downloads history for the target room, the base, and a
claim's planned route. Then it **follows the creeps**: whenever one of the directive's creeps
leaves a room by an edge tile (or appears on one), the room on that side is added, up to
`--max-rooms`. Chunks go to the shared cache in `data/recordings/history/<shard>/<room>/` and are
hard-linked into the event folder:

```
data/recordings/events/<shard>/<date>_<room>_<kind>[_<directive>]/
  manifest.json      kind, rooms (chunks, missing, failed), ticks, tasks, when captured
  directive.json     the directive, if still in Memory
  events.json        its journal events
  terrain/<room>.json
  history/<room>/    <room>_<tick>.json, 100 ticks each
  reports/           timeline.txt, and attack.txt for military directives
  replay.html        the replay page (below)
```

A missing chunk (404) isn't an error: the server keeps no history for stretches when nothing
happens in a room, and old history ages out. How long it keeps history varies by room, from about
35,000 ticks to 300,000 ticks. Capture an event within 36 hours to be safe.

## Replay page

`node scripts/build-replay.js <event folder>` writes `replay.html` (`capture-event.js` runs it
automatically). It's one self-contained file that you open from disk:

- Every captured room is drawn at its map position, so creeps can be watched moving between rooms.
  The room selector zooms into one.
- Creeps are coloured by owner, with a red arc for damage. Lines show attack (red), ranged attack
  (blue) and heal (green), and a ring shows a ranged mass attack. "work actions" adds harvest,
  build, repair and upgrade. Hovering a tile shows its objects: hits, body, energy, time to live
  and actions.
- Key moments sit on the timeline and in a filterable list: deaths ("killed" only if the creep was
  damaged, since history doesn't say why it's gone), structures destroyed, controller and safe mode
  changes, the event's creeps entering rooms, and journal events. Click one to jump to it.
- Keys: Space to play or pause, ← and → to step 1 tick, Shift for 10. The URL keeps the tick
  (`#t=75251961&room=W12S15`), so a bookmark returns to the same moment.

The build script cleans the history with `replay()` in `scripts/lib/history.js` and stores a full
state every 100 ticks plus per-tick changes, so seeking is quick. The page shows only game state.
Why the bot did something (tasks, intents) needs the flight recorder in [ROOM_REPLAY.md](ROOM_REPLAY.md).
