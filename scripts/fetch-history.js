// Downloads room-history chunks (100 ticks each) from the official server. No auth needed.
// Chunks already on disk are skipped, so re-running extends a download.
import { parseArgs } from 'node:util';
import { ROOM_NAME, exitWithUsage, getTime } from './lib/screeps-api.js';
import { historyDir } from './lib/history.js';
import { chunkTicks, downloadChunks } from './lib/download.js';

const USAGE = `node scripts/fetch-history.js <room> (<fromTick> <toTick> | --last <ticks>)
    [--shard shard0] [--out <dir>] [--concurrency 2]
  Default --out is data/recordings/history/<shard>/<room>/.`;

const { values: opts, positionals: [room, fromArg, toArg] } = parseArgs({
  allowPositionals: true,
  options: {
    shard: { type: 'string', default: 'shard0' },
    out: { type: 'string' },
    last: { type: 'string' },
    concurrency: { type: 'string', default: '2' },
  },
});
if (!room || !ROOM_NAME.test(room)) exitWithUsage(USAGE, room && `${room} is not a room name`);

let from, to;
if (opts.last) {
  // The chunk containing "now" is never there yet; the newest one is usually 1-2 chunks behind.
  to = Math.floor((await getTime(opts.shard)) / 100) * 100 - 100;
  from = to - Math.ceil(Number(opts.last) / 100) * 100 + 100;
} else if (fromArg && toArg) {
  from = Math.floor(Number(fromArg) / 100) * 100;
  to = Number(toArg);
} else {
  exitWithUsage(USAGE);
}

const out = opts.out ?? historyDir(opts.shard, room);
const ticks = chunkTicks(from, to);
console.log(`${room} on ${opts.shard}: ticks ${from}-${ticks.at(-1) + 99} (${ticks.length} chunks) -> ${out}`);
const r = await downloadChunks({ shard: opts.shard, room, from, to, out, concurrency: opts.concurrency });
console.log(`saved ${r.saved}, already had ${r.skipped}, missing (404) ${r.missing.length}, failed ${r.failed.length}`);
if (r.missing.length) console.log(`missing: ${r.missing.join(' ')}`);
if (r.failed.length) console.log(`failed: ${r.failed.join(' ')}`);
