// Lists the bot's event journal: attacks, defenses and claims (see docs/EVENT_JOURNAL.md).
import { parseArgs } from 'node:util';
import { exitWithUsage, getTime } from './lib/screeps-api.js';
import { formatEvent, getJournal } from './lib/journal.js';

const USAGE = `node scripts/list-events.js [--shard shard0] [--room <room>] [--directive <id>] [--kind <kind>]
    [--limit 50] [--json]
  Newest last. --kind matches a prefix, e.g. --kind squad.`;

const { values: opts } = parseArgs({
  options: {
    shard: { type: 'string', default: 'shard0' },
    room: { type: 'string' },
    directive: { type: 'string' },
    kind: { type: 'string' },
    limit: { type: 'string', default: '50' },
    json: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
});
if (opts.help) exitWithUsage(USAGE);

const [now, journal] = await Promise.all([getTime(opts.shard), getJournal(opts.shard)]);
const events = journal
  .filter(e => !opts.room || e.room === opts.room || e.base === opts.room)
  .filter(e => !opts.directive || e.directive === opts.directive)
  .filter(e => !opts.kind || e.kind.startsWith(opts.kind))
  .slice(-Number(opts.limit));

if (opts.json) {
  console.log(JSON.stringify({ shard: opts.shard, time: now, events }, null, 1));
} else if (events.length === 0) {
  console.log(`No journal events on ${opts.shard}${journal.length ? ' matching that' : ''} (tick ${now}).`);
} else {
  console.log(`${opts.shard}, tick ${now}: ${events.length} of ${journal.length} events`);
  for (const e of events) console.log(formatEvent(e, now));
}
