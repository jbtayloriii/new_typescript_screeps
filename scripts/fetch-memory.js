// Downloads Memory (or one path in it) from a shard, with the game tick it was read at.
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { getMemory, getTime } from './lib/screeps-api.js';

// Usage: node scripts/fetch-memory.js [path, e.g. rooms.W1N1] [--shard shard0] [--out file.json]
// Without --out, prints the JSON.
const { values: opts, positionals: [memPath] } = parseArgs({
  allowPositionals: true,
  options: { shard: { type: 'string', default: 'shard0' }, out: { type: 'string' } },
});

const time = await getTime(opts.shard);
const data = await getMemory(memPath, opts.shard);
const json = JSON.stringify({ time, shard: opts.shard, path: memPath ?? '', data }, null, 1);
if (opts.out) {
  fs.writeFileSync(opts.out, json);
  console.log(`tick ${time}: wrote ${JSON.stringify(data ?? null).length} bytes of Memory to ${opts.out}`);
} else {
  console.log(json);
}
