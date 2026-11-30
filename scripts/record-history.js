// Records room history from a screeps.com link (or a room name) into an event folder with
// reports and a replay page. The website's history view plays the same 100-tick chunks the
// scripts download, so this reads those directly; nothing is scraped from the page.
//
// Hands each room to capture-event.js (by-room mode), which downloads the chunks, saves terrain,
// writes reports and builds replay.html.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { REPO_ROOT, ROOM_NAME, exitWithUsage, getTime } from './lib/screeps-api.js';

const USAGE = `node scripts/record-history.js <link | room> [<link | room> ...] [options]
  <link>  a screeps.com page, e.g. https://screeps.com/a/#!/history/shard1/W12S15?t=75251900
          (a #!/room/... link, or one without ?t=, means the latest ticks)
  <room>  a room name, with --shard and --tick
  Options: --shard shard0, --tick <tick>, --before 500, --after 1500 (ticks around the tick;
           without a tick, the last --before + --after ticks), --follow (also record the rooms
           our creeps there came from and went to), --no-replay, --concurrency 2
  Saves to data/recordings/events/<shard>/<date>_<room>_history_t<tick>/.`;

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    shard: { type: 'string', default: 'shard0' },
    tick: { type: 'string' },
    before: { type: 'string', default: '500' },
    after: { type: 'string', default: '1500' },
    follow: { type: 'boolean', default: false },
    'no-replay': { type: 'boolean', default: false },
    concurrency: { type: 'string', default: '2' },
  },
});
if (!positionals.length) exitWithUsage(USAGE);

/** { shard, room, tick? } from a screeps.com link or a room name. */
function parseTarget(arg) {
  if (ROOM_NAME.test(arg)) return { shard: opts.shard, room: arg, tick: opts.tick ? Number(opts.tick) : undefined };
  let url;
  try {
    url = new URL(arg);
  } catch {
    exitWithUsage(USAGE, `${arg} is not a screeps.com link or a room name`);
  }
  if (!/(^|\.)screeps\.com$/.test(url.hostname)) exitWithUsage(USAGE, `${arg} is not a screeps.com link`);
  if (!url.pathname.startsWith('/a/')) {
    exitWithUsage(USAGE, `${arg}: only the main server (screeps.com/a/) is supported, not ${url.pathname.split('/')[1]}`);
  }
  const m = /^#!\/(history|room)\/([^/?]+)\/([WE]\d+[NS]\d+)(?:\?(.*))?$/.exec(url.hash);
  if (!m) exitWithUsage(USAGE, `${arg}: expected a #!/history/<shard>/<room> or #!/room/<shard>/<room> link`);
  const t = new URLSearchParams(m[4] ?? '').get('t');
  return { shard: m[2], room: m[3], tick: t ? Number(t) : opts.tick ? Number(opts.tick) : undefined };
}

const targets = positionals.map(parseTarget);
for (const { shard } of targets) fs.mkdirSync(path.join(REPO_ROOT, 'data/recordings/events', shard), { recursive: true });
const before = Number(opts.before), after = Number(opts.after);
const now = {};
let failed = 0;
for (const { shard, room, tick } of targets) {
  now[shard] ??= await getTime(shard);
  // The chunk holding "now" isn't published yet; without a tick, end at the current tick and let
  // capture-event.js report what's missing.
  const center = tick ?? now[shard] - after;
  const from = Math.max(0, center - before), to = Math.min(now[shard], center + after);
  if (tick !== undefined && tick > now[shard]) {
    console.error(`${room} on ${shard}: tick ${tick} is in the future (now ${now[shard]}); skipping.`);
    failed++;
    continue;
  }
  const label = `t${tick ?? from}`;
  const existing = new Set(fs.readdirSync(path.join(REPO_ROOT, 'data/recordings/events', shard), { withFileTypes: true }).map(d => d.name));
  const args = [
    path.join(REPO_ROOT, 'scripts/capture-event.js'),
    '--shard', shard, '--room', room, '--from', String(from), '--to', String(to),
    '--kind', 'history', '--id', label, '--margin', '0', '--concurrency', opts.concurrency,
    ...(opts.follow ? [] : ['--no-trace']),
    ...(opts['no-replay'] ? ['--no-replay'] : []),
  ];
  console.log(`\n== ${room} on ${shard}, ticks ${from}-${to}${tick !== undefined ? ` around ${tick}` : ''}`);
  let output;
  try {
    output = execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  } catch (e) {
    console.error(`capture-event.js failed for ${room}: ${e.message.split('\n')[0]}`);
    failed++;
    continue;
  }
  process.stdout.write(output);
  const out = /^saved (.+)$/m.exec(output)?.[1];
  const manifest = out && JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  if (!manifest || Object.values(manifest.rooms).every(r => r.chunks === 0)) {
    console.error(`No history on the server for ${room} in ticks ${from}-${to}: too old, or nothing happened in the room then.`);
    // Don't leave an empty folder behind (only one this run created).
    if (out && !existing.has(path.basename(out))) fs.rmSync(out, { recursive: true, force: true });
    failed++;
    continue;
  }
  const replay = path.join(out, 'replay.html');
  if (fs.existsSync(replay)) console.log(`open: file://${replay}#t=${tick ?? from}`);
}
process.exitCode = failed ? 1 : 0;
