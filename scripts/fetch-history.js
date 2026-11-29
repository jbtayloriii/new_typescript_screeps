// Downloads room-history chunks (100 ticks each) from the official server. No auth needed.
// Chunks already on disk are skipped, so re-running extends a download.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ROOM_NAME, exitWithUsage, getTime, historyUrl } from './lib/screeps-api.js';
import { historyDir } from './lib/history.js';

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
fs.mkdirSync(out, { recursive: true });

const queue = [];
for (let t = from; t <= to; t += 100) queue.push(t);
const total = queue.length;
const missing = [], failed = [];
let saved = 0, skipped = 0;

async function fetchChunk(tick) {
  const file = path.join(out, `${room}_${tick}.json`);
  if (fs.existsSync(file)) return skipped++;
  for (let attempt = 0; attempt < 8; attempt++) {
    const res = await fetch(historyUrl(opts.shard, room, tick));
    if (res.status === 404) return missing.push(tick);
    if (res.ok) {
      fs.writeFileSync(file, await res.text());
      return saved++;
    }
    await new Promise(r => setTimeout(r, 3000));
  }
  failed.push(tick);
}

console.log(`${room} on ${opts.shard}: ticks ${from}-${to + 99} (${total} chunks) -> ${out}`);
await Promise.all(Array.from({ length: Number(opts.concurrency) }, async () => {
  while (queue.length) await fetchChunk(queue.shift());
}));
console.log(`saved ${saved}, already had ${skipped}, missing (404) ${missing.length}, failed ${failed.length}`);
if (missing.length) console.log(`missing: ${missing.join(' ')}`);
if (failed.length) console.log(`failed: ${failed.join(' ')}`);
