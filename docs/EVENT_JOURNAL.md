# Event journal and event capture

The bot keeps a short journal of major events, meaning attacks, defenses and claims. Scripts use it to
find the ticks to pull room history for, and save each event as a folder that still works after
the server drops the history. Related: [ROOM_REPLAY.md](ROOM_REPLAY.md) (history format and the
planned flight recorder).

## In the game: the journal ([src/journal/](../src/journal/))

Events are queued in `Memory.journal.pending` and moved into **memory segment 90** at the end of
the tick once it's loaded (`flushJournal` in `main.ts`). The segment keeps the newest 300 events
(at most 90 KB). Segments 50–89 stay free for the flight recorder.

| Event | Recorded by | When |
| --- | --- | --- |
| `directiveCreated` | `DirectiveStore.add` | An attack, defend, escort or claim directive is created (planner, flag or console) |
| `directiveEnded` | `DirectiveStore.end` | It finishes or is cancelled, with the reason |
| `claimPhase` | `DirectiveStore.update` | A claim changes phase (scouting → evaluating → claiming → building → incubating) |
| `squadEngage` | `squadTask.decide` | The squad leaves the rally point (home defense: the first defender spawns) |
| `squadRetreat` / `squadRecover` | `squadTask.decide` | Below the retreat threshold / healed and going back in |
| `squadRecall` | `squadTask.decide` | Called back from the field, for example by the target's safe mode |
| `squadArrived` | `squadTask.decide` | The first member reaches the target room. Members get `memory.arrived` so it's recorded once |
| `hostileSafeMode` | `Headquarters` | Intel shows a new safe mode in a room a military directive targets |
| `safeModeActivated` | `executeIntents` | We activated safe mode |
| `structureLost` | `Headquarters` | One of our structures is destroyed while a base defends its own room (from the room's event log) |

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
```

A missing chunk (404) isn't an error: the server keeps no history for stretches when nothing
happens in a room, and old history ages out. How long it keeps history varies by room, from about
35,000 ticks to 300,000 ticks. Capture an event within 36 hours to be safe.
