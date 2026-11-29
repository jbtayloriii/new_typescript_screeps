// Small client for the Screeps HTTP API, using the token in screeps.json ("main" entry).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const CACHE_DIR = path.join(REPO_ROOT, 'scripts/.cache');

let config;
export function loadConfig() {
  if (config) return config;
  const file = path.join(REPO_ROOT, 'screeps.json');
  if (!fs.existsSync(file)) throw new Error(`No ${file}; copy screeps.example.json and add a token.`);
  const main = JSON.parse(fs.readFileSync(file, 'utf8')).main;
  const port = main.port && ![80, 443].includes(Number(main.port)) ? `:${main.port}` : '';
  const prefix = (main.path || '/').replace(/\/?$/, '/');
  config = { token: main.token, base: `${main.protocol || 'https'}://${main.hostname}${port}${prefix}` };
  return config;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** GET an API endpoint, e.g. get('game/room-objects', { room: 'W1N1', shard: 'shard0' }). */
export async function get(endpoint, params = {}) {
  const { token, base } = loadConfig();
  const url = new URL(`api/${endpoint}`, base);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers: { 'X-Token': token } });
    if (res.status === 429 && attempt < 3) {
      const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
      const wait = reset > Date.now() ? Math.min(reset - Date.now(), 60_000) : 5_000;
      console.error(`Rate limited on ${endpoint}; waiting ${Math.ceil(wait / 1000)}s`);
      await sleep(wait);
      continue;
    }
    if (!res.ok) throw new Error(`GET ${endpoint} failed: ${res.status} ${await res.text()}`);
    const body = await res.json();
    if (body.error) throw new Error(`GET ${endpoint} failed: ${body.error}`);
    return body;
  }
}

/** Memory (or one path in it) for a shard, decoded. */
export async function getMemory(memPath, shard) {
  const res = await get('user/memory', { path: memPath || undefined, shard });
  let data = res.data;
  if (typeof data === 'string' && data.startsWith('gz:')) {
    data = JSON.parse(zlib.gunzipSync(Buffer.from(data.slice(3), 'base64')).toString());
  }
  return data;
}

export async function getTime(shard) {
  return (await get('game/time', { shard })).time;
}

/**
 * Our user id, for telling our objects apart in room history.
 * Uses SCREEPS_USER_ID if set, else a cached copy, else asks the API once.
 */
export async function myUserId() {
  if (process.env.SCREEPS_USER_ID) return process.env.SCREEPS_USER_ID;
  const file = path.join(CACHE_DIR, 'me.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))._id;
  } catch {}
  const me = await get('auth/me');
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ _id: me._id, username: me.username }));
  return me._id;
}

/** URL of one room-history chunk (official server: 100 ticks per chunk). */
export function historyUrl(shard, room, tick) {
  return new URL(`room-history/${shard}/${room}/${tick}.json`, loadConfig().base).toString();
}

export const ROOM_NAME = /^[WE]\d+[NS]\d+$/;

/** Room name -> world coordinates (E0 is x=0, W0 is x=-1; S0 is y=0, N0 is y=-1). */
export function roomCoords(name) {
  const [, h, x, v, y] = /^([WE])(\d+)([NS])(\d+)$/.exec(name);
  return { x: h === 'E' ? Number(x) : -Number(x) - 1, y: v === 'S' ? Number(y) : -Number(y) - 1 };
}

export function roomName({ x, y }) {
  return `${x >= 0 ? `E${x}` : `W${-x - 1}`}${y >= 0 ? `S${y}` : `N${-y - 1}`}`;
}

export function exitWithUsage(usage, message) {
  if (message) console.error(message);
  console.error(`Usage: ${usage}`);
  process.exit(1);
}
