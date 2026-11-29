// Prints our account: username, GCL, CPU per shard, owned rooms and code branches.
import { get } from './lib/screeps-api.js';

const me = await get('auth/me');
console.log('user', me.username, me._id);
console.log('gcl', me.gcl, 'cpu per shard', JSON.stringify(me.cpuShard));

const rooms = await get('user/rooms', { id: me._id });
for (const [shard, list] of Object.entries(rooms.shards ?? {})) if (list.length) console.log('rooms', shard, list.join(' '));

const branches = await get('user/branches');
for (const b of branches.list ?? []) {
  const active = [b.activeWorld && 'world', b.activeSim && 'sim'].filter(Boolean).join(',');
  console.log('branch', b.branch + (active ? ` (active: ${active})` : ''));
}
