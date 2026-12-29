import { describe, expect, test } from '@jest/globals';
import { planDirectives } from 'directives/planning';
import { Directive } from 'directives/types';
import { POWER_ATTACKER_BODY, POWER_HAULER_BODY, POWER_HEALER_BODY } from 'highways/harvest';
import { Intent } from 'intents/types';
import { getRange } from 'snapshot/queries';
import { MyCreepSnapshot, Pos } from 'snapshot/types';
import { countParts } from 'spawning/body';
import { planSpawnQueue } from 'spawning/plan_spawns';
import { aTaskContext } from 'testing/builders/context';
import { aRoom } from 'testing/builders/room_snapshot_builder';
import { worldOf } from 'testing/builders/world';
import { HARVEST_PAIR_PRIORITY, HARVEST_URGENT_PRIORITY, harvestStatus, powerHarvestTask } from './power_harvest_task';
import { PowerHarvestTaskMemory } from './types';

const HOME = 'W11S14';
const HIGHWAY = 'W10S14';
const BANK = 'bank' as Id<Structure>;
const task: PowerHarvestTaskMemory = { name: 'ph', roomName: HOME, type: 'powerHarvest', targetRoom: HIGHWAY, directiveId: 'd1' };
const stations = [
    { attacker: { x: 24, y: 24 }, healer: { x: 23, y: 23 }, ticks: 25 },
    { attacker: { x: 24, y: 26 }, healer: { x: 23, y: 27 }, ticks: 25 },
];
const directive = (overrides: Partial<Directive> = {}): Directive => ({
    id: 'd1', type: 'powerHarvest', targetRoom: HIGHWAY, source: 'manual', status: 'active', createdAt: 1, baseRoomName: HOME,
    bank: { id: BANK, x: 25, y: 25, power: 3000, hits: 2000000, decaysAt: 5000, openSpots: 8 },
    highway: { ticks: 60, exits: [{ x: 49, y: 20, roomName: HOME }] }, stations, ...overrides,
});

type Role = 'powerAttacker' | 'powerHealer' | 'powerHauler';
function creep(role: Role, roomName: string, x: number, y: number, pair?: number, overrides: Partial<MyCreepSnapshot> = {}): MyCreepSnapshot {
    const body = { powerAttacker: POWER_ATTACKER_BODY, powerHealer: POWER_HEALER_BODY, powerHauler: POWER_HAULER_BODY }[role].base!;
    const [c] = aRoom(roomName).withMyCreep(`${role}${pair ?? ''}`, x, y, {
        activeParts: countParts(body), hits: body.length * 100, hitsMax: body.length * 100,
        store: { energy: 0, energyCapacity: role === 'powerHauler' ? 1250 : 0, freeCapacity: role === 'powerHauler' ? 1250 : 0 },
        memory: { taskName: 'ph', baseRoomName: HOME, role, ...(pair !== undefined ? { pair } : {}) }, ...overrides,
    }).build().creepsPresent;
    return c;
}
const home = () => aRoom(HOME).withTick(100).withRcl(8).withSpawn(10, 10, { id: 'sp' as Id<Structure> })
    .withStructure(STRUCTURE_STORAGE, 12, 10, { id: 'st' as Id<Structure> });
function context(creeps: MyCreepSnapshot[], d: Directive = directive(), highway?: ReturnType<typeof aRoom>) {
    const room = home().build();
    return aTaskContext(room, { creeps, directives: { d1: d }, world: worldOf([room, ...(highway ? [highway.build()] : [])], { myCreeps: creeps }) });
}
const requests = (creeps: MyCreepSnapshot[], d?: Directive) => powerHarvestTask.getSpawnRequests(task, context(creeps, d))
    .map(r => ({ ...r.memory, priority: r.priority }));

describe('power harvest spawning', () => {
    const pair = (id: number, ttl = 1400) => [
        creep('powerHealer', HIGHWAY, stations[id % 2].healer.x, stations[id % 2].healer.y, id, { ticksToLive: ttl }),
        creep('powerAttacker', HIGHWAY, stations[id % 2].attacker.x, stations[id % 2].attacker.y, id, { ticksToLive: ttl }),
    ];

    test('a healer first, then quickly its attacker, then the next pair', () => {
        expect(requests([])).toEqual([{ role: 'powerHealer', pair: 0, priority: HARVEST_PAIR_PRIORITY }]);
        expect(requests([creep('powerHealer', HOME, 11, 11, 0, { spawning: true, ticksToLive: undefined })]))
            .toEqual([{ role: 'powerAttacker', pair: 0, priority: HARVEST_URGENT_PRIORITY }]);
        expect(requests(pair(0))).toEqual([{ role: 'powerHealer', pair: 1, priority: HARVEST_PAIR_PRIORITY }]);
    });

    test('no more pairs than stations, until one is about to die', () => {
        expect(requests([...pair(0), ...pair(1)])).toEqual([]);
        expect(requests([...pair(0, 300), ...pair(1)])).toEqual([{ role: 'powerHealer', pair: 2, priority: HARVEST_PAIR_PRIORITY }]);
    });

    test('no more pairs once the living ones will break the bank, or when time is up', () => {
        const almost = directive({ bank: { ...directive().bank!, hits: 700000 } });
        expect(requests(pair(0), almost).filter(r => r.role !== 'powerHauler')).toEqual([]);
        expect(requests([], directive({ bank: { ...directive().bank!, decaysAt: 600 } }))).toEqual([]);
    });

    test('replaces a lost partner only for a creep with enough life left', () => {
        const [healer, attacker] = pair(0);
        expect(requests([healer])[0]).toMatchObject({ role: 'powerAttacker', pair: 0 });
        expect(requests([attacker])[0]).toMatchObject({ role: 'powerHealer', pair: 0 });
        expect(requests([{ ...healer, ticksToLive: 400 }])[0]).toMatchObject({ role: 'powerHealer', pair: 2 });
    });

    test('haulers for all the power, when the bank is close to breaking', () => {
        const roles = (hits: number) => requests([...pair(0), ...pair(1)], directive({ bank: { ...directive().bank!, hits } })).map(r => r.role);
        expect(roles(1000000)).toEqual([]);
        expect(roles(500000)).toEqual(['powerHauler', 'powerHauler', 'powerHauler']);
    });

    test('while hauling: only haulers still missing for what is left', () => {
        const d = directive({ harvestPhase: 'hauling', loosePower: 2000 });
        expect(requests([], d)).toHaveLength(2);
        expect(requests([creep('powerHauler', HIGHWAY, 20, 20)], d)).toHaveLength(1);
        expect(requests([], { ...d, loosePower: 50 })).toEqual([]);
    });
});

describe('power harvest creeps', () => {
    const decide = (creeps: MyCreepSnapshot[], d?: Directive, highway?: ReturnType<typeof aRoom>) => powerHarvestTask.decide(task, context(creeps, d, highway));
    const attacker = (x = 24, y = 24, overrides = {}) => creep('powerAttacker', HIGHWAY, x, y, 0, overrides);
    const healer = (x = 23, y = 23) => creep('powerHealer', HIGHWAY, x, y, 0);
    const kinds = (intents: Intent[]) => intents.map(i => i.kind);

    test('the pair leaves by the saved exit, and attacks only once both are in place', () => {
        expect(decide([creep('powerHealer', HOME, 11, 11, 0)])).toEqual([
            { kind: 'move', creepName: 'powerHealer0', target: { x: 49, y: 20, roomName: HOME }, range: 0 },
        ]);
        expect(kinds(decide([attacker(), healer(20, 20)]))).toEqual(['move']);
        expect(decide([attacker(), healer()])).toEqual([
            { kind: 'heal', creepName: 'powerHealer0', targetId: expect.anything() },
            { kind: 'attack', creepName: 'powerAttacker0', targetId: BANK },
        ]);
    });

    test('a badly hurt attacker stops and is healed', () => {
        expect(kinds(decide([attacker(24, 24, { hits: 1000 }), healer()]))).toEqual(['heal']);
    });

    test('a replacement waits nearby while the old pair holds its station', () => {
        const next = creep('powerHealer', HIGHWAY, 10, 20, 2);
        expect(decide([attacker(), healer(), next, creep('powerAttacker', HIGHWAY, 9, 20, 2)])).toContainEqual(
            { kind: 'move', creepName: 'powerHealer2', target: { ...stations[0].healer, roomName: HIGHWAY }, range: 5 });
    });

    test('haulers wait, load from the ruin and the ground, and go home full', () => {
        const hauler = (x: number, y: number, power = 0, roomName = HIGHWAY) => creep('powerHauler', roomName, x, y, undefined, {
            store: { energy: 0, energyCapacity: 1250, freeCapacity: 1250 - power }, ...(power > 0 ? { resources: { [RESOURCE_POWER]: power } } : {}),
        });
        const hauling = directive({ harvestPhase: 'hauling', loosePower: 3000 });
        expect(decide([hauler(10, 20)])).toEqual([{ kind: 'move', creepName: 'powerHauler', target: { x: 25, y: 25, roomName: HIGHWAY }, range: 5 }]);
        const ruin = aRoom(HIGHWAY).withRuin(25, 25, 0, { id: 'ruin' as Id<Ruin>, resources: { [RESOURCE_POWER]: 3000 } });
        expect(decide([hauler(24, 25)], hauling, ruin)).toEqual([{ kind: 'withdraw', creepName: 'powerHauler', targetId: 'ruin', resource: RESOURCE_POWER }]);
        const drop = aRoom(HIGHWAY).withDrop(25, 25, 3000, RESOURCE_POWER).withDrop(24, 24, 100);
        expect(kinds(decide([hauler(24, 25)], hauling, drop))).toEqual(['pickup']);
        expect(decide([hauler(24, 25, 1250)], hauling, drop)).toEqual([{ kind: 'move', creepName: 'powerHauler', target: { x: 0, y: 20, roomName: HIGHWAY }, range: 0 }]);
        // Fighters near: go with what it has.
        expect(kinds(decide([hauler(24, 25, 300)], hauling, drop.withHostile(28, 28)))).toEqual(['move']);
        expect(decide([hauler(13, 11, 1250, HOME)], hauling)).toEqual([{ kind: 'transfer', creepName: 'powerHauler', targetId: 'st', resource: RESOURCE_POWER }]);
    });

    test('attackers and healers go home to be recycled once the bank is broken', () => {
        const hauling = directive({ harvestPhase: 'hauling', loosePower: 3000 });
        expect(decide([attacker()], hauling)).toEqual([{ kind: 'move', creepName: 'powerAttacker0', target: { x: 0, y: 20, roomName: HIGHWAY }, range: 0 }]);
        expect(kinds(decide([creep('powerAttacker', HOME, 11, 11, 0)], hauling))).toEqual(['recycle']);
    });

    test('does nothing before the stations are worked out, and says how it is going', () => {
        expect(decide([attacker()], directive({ stations: undefined }))).toEqual([]);
        expect(harvestStatus(task, context([attacker(), healer()], directive({ bank: { ...directive().bank!, hits: 500000 } })))).toBe('bank 25%, 1 pair on it');
    });
});

/**
 * A whole harvest, tick by tick, against a small model of the game: walking a tile a tick without
 * sharing tiles, spawn times and energy, creep lives, the bank hitting back, and the ruin turning
 * into a pile. Runs the real empire planner, spawn planner and task.
 */
function simulate(opts: { travel?: number, power?: number, walls?: (x: number, y: number) => boolean, refill?: number } = {}) {
    const { travel = 60, power = 3000, refill = 30 } = opts;
    interface Sim { name: string; body: BodyPartConstant[]; memory: CreepMemory; pos: Pos; ttl: number; hits: number; power: number; spawnLeft: number }
    let creeps: Sim[] = [];
    let energy = 12900;
    let hits = POWER_BANK_HITS;
    let ruin = 0, ruinLeft = 0, pile = 0, stored = 0, spent = 0, attackerDeaths = 0;
    const spawnedRoles: Record<string, number> = {};
    // One exit tile; the walk before it stands for the rest of the route.
    let d = directive({ stations: undefined, highway: { ticks: travel, exits: [{ x: 49, y: 20, roomName: HOME }] },
        bank: { ...directive().bank!, power, decaysAt: 5000 } });
    const terrain = { isWall: (x: number, y: number) => opts.walls?.(x, y) ?? false, isSwamp: () => false };
    const spawnPos = { x: 49 - Math.min(48, travel), y: 20 };

    const snapshot = (c: Sim): MyCreepSnapshot => ({
        id: c.name as Id<Creep>, name: c.name, pos: c.pos, hits: c.hits, hitsMax: c.body.length * 100, activeParts: countParts(c.body),
        store: { energy: 0, energyCapacity: 50 * (countParts(c.body)[CARRY] ?? 0), freeCapacity: 50 * (countParts(c.body)[CARRY] ?? 0) - c.power },
        spawning: c.spawnLeft > 0, ticksToLive: c.spawnLeft > 0 ? undefined : c.ttl, memory: c.memory, ...(c.power > 0 ? { resources: { [RESOURCE_POWER]: c.power } } : {}),
    });

    for (let tick = 1; tick <= 7000; tick++) {
        const mine = creeps.map(snapshot);
        const homeRoom = aRoom(HOME).withTick(tick).withRcl(8).withEnergy(energy, 12900)
            .withStructure(STRUCTURE_STORAGE, spawnPos.x + 2, 22, { id: 'st' as Id<Structure> });
        [0, 1, 2].forEach(i => homeRoom.withSpawn(spawnPos.x, 18 + 2 * i, { id: `sp${i}` as Id<Structure>, spawning: creeps.some(c => c.spawnLeft > 0 && c.memory.spot?.x === i) }));
        const rooms = [homeRoom.build()];
        if (creeps.some(c => c.pos.roomName === HIGHWAY)) {
            const highway = aRoom(HIGHWAY).withTick(tick);
            if (hits > 0 && tick < 5000) highway.withStructure(STRUCTURE_POWER_BANK, 25, 25, { id: BANK, owner: 'other', hits });
            if (ruin > 0) highway.withRuin(25, 25, 0, { id: 'ruin' as Id<Ruin>, resources: { [RESOURCE_POWER]: ruin } });
            if (pile > 0) highway.withDrop(25, 25, pile, RESOURCE_POWER);
            rooms.push(highway.build());
        }
        const world = worldOf(rooms, { myCreeps: mine, terrain: { [HIGHWAY]: terrain } });

        const changes = planDirectives({ world, directives: [d], intel: {}, bases: [
            { roomName: HOME, energyCapacity: 12900, staticMining: false, rcl: 8, storageEnergy: 300000, underAttack: false }] });
        for (const u of changes.update) d = { ...d, ...u.patch };
        const [ended] = changes.end;
        if (ended) {
            return { tick, status: ended.status, reason: ended.reason, stored, spent, spawnedRoles, attackerDeaths, d };
        }

        const ctx = aTaskContext(rooms[0], { world, creeps: mine, directives: { d1: d } });
        const intents: Intent[] = [...planSpawnQueue(rooms[0], powerHarvestTask.getSpawnRequests(task, ctx)).intents, ...powerHarvestTask.decide(task, ctx)];
        const byName = new Map(creeps.map(c => [c.name, c]));
        for (const i of intents) {
            if (i.kind === 'spawn') {
                const cost = i.body.reduce((sum, p) => sum + BODYPART_COST[p], 0);
                energy -= cost;
                spent += cost;
                spawnedRoles[i.memory.role!] = (spawnedRoles[i.memory.role!] ?? 0) + 1;
                const index = Number(i.spawnId.slice(2));
                creeps.push({ name: i.name, body: i.body, memory: { ...i.memory, spot: { x: index, y: 0 } }, ttl: CREEP_LIFE_TIME, hits: i.body.length * 100, power: 0,
                    spawnLeft: i.body.length * CREEP_SPAWN_TIME, pos: { x: spawnPos.x + 1, y: 18 + 2 * index, roomName: HOME } });
                continue;
            }
            const c = 'creepName' in i ? byName.get(i.creepName) : undefined;
            if (!c) continue;
            switch (i.kind) {
                case 'move': {
                    if (getRange(c.pos, i.target) <= i.range) break;
                    const steps = [-1, 0, 1].flatMap(dx => [-1, 0, 1].map(dy => ({ ...c.pos, x: c.pos.x + dx, y: c.pos.y + dy })))
                        .filter(p => p.x >= 0 && p.y >= 0 && p.x <= 49 && p.y <= 49
                            && !(p.roomName === HIGHWAY && (terrain.isWall(p.x, p.y) || (hits > 0 && p.x === 25 && p.y === 25)))
                            && !creeps.some(o => o !== c && o.spawnLeft === 0 && getRange(o.pos, p) === 0))
                        .sort((a, b) => getRange(a, i.target) - getRange(b, i.target)
                            || Math.hypot(a.x - i.target.x, a.y - i.target.y) - Math.hypot(b.x - i.target.x, b.y - i.target.y));
                    if (steps[0]) c.pos = steps[0];
                    break;
                }
                case 'attack':
                    hits -= 600;
                    c.hits -= 300;
                    break;
                case 'heal':
                    byName.get(i.targetId as string)!.hits += 300;
                    break;
                case 'withdraw': case 'pickup': {
                    const taken = Math.min(1250 - c.power, i.kind === 'withdraw' ? ruin : pile);
                    c.power += taken;
                    if (i.kind === 'withdraw') ruin -= taken; else pile -= taken;
                    break;
                }
                case 'transfer':
                    stored += c.power;
                    c.power = 0;
                    break;
                case 'recycle':
                    c.ttl = 0;
                    break;
            }
        }
        for (const c of creeps) {
            c.hits = Math.min(c.hits, c.body.length * 100);
            if (c.hits <= 0) attackerDeaths++;
            if (c.spawnLeft > 0) c.spawnLeft--; else c.ttl--;
            // Exit tiles lead to the other room.
            if (c.pos.roomName === HOME && c.pos.x === 49) c.pos = { x: 0, y: c.pos.y, roomName: HIGHWAY };
            else if (c.pos.roomName === HIGHWAY && c.pos.x === 0) c.pos = { x: 49, y: c.pos.y, roomName: HOME };
        }
        creeps = creeps.filter(c => c.ttl > 0 && c.hits > 0);
        if (hits <= 0 && ruin === 0 && ruinLeft === 0 && pile === 0 && d.harvestPhase !== 'hauling') {
            ruin = power;
            ruinLeft = 10;
        }
        if (ruinLeft > 0 && --ruinLeft === 0) {
            pile += ruin;
            ruin = 0;
        }
        pile -= Math.ceil(pile / 1000);
        energy = Math.min(12900, energy + refill);
    }
    throw new Error(`still going: ${JSON.stringify({ hits, stored, d })}`);
}

describe('a whole harvest', () => {
    test('breaks the bank with the pairs planned, and brings nearly all the power home', () => {
        const r = simulate();
        expect(r).toMatchObject({ status: 'done', attackerDeaths: 0, spawnedRoles: { powerHealer: 3, powerAttacker: 3, powerHauler: 3 } });
        expect(r.stored).toBeGreaterThan(3000 * 0.95);
        expect(r.d.powerHome).toBe(r.stored);
        expect(r.reason).toBe(`${r.stored} of 3000 power brought home`);
        expect(r.tick).toBeLessThan(3000);
    });

    test('with room for one pair, later pairs take over its station', () => {
        // Walls around the bank, but for one tile.
        const walls = (x: number, y: number) => Math.max(Math.abs(x - 25), Math.abs(y - 25)) === 1 && !(x === 24 && y === 25);
        const r = simulate({ walls, refill: 60 });
        expect(r.status).toBe('done');
        expect(r.d.stations).toHaveLength(1);
        expect(r.spawnedRoles.powerAttacker).toBeGreaterThanOrEqual(3);
        expect(r.spawnedRoles.powerAttacker).toBeLessThanOrEqual(4);
        expect(r.stored).toBeGreaterThan(3000 * 0.95);
    });

    test('the biggest bank takes 8 haulers', () => {
        const r = simulate({ power: 10000, refill: 60 });
        expect(r.spawnedRoles.powerHauler).toBe(8);
        expect(r.stored).toBeGreaterThan(10000 * 0.9);
    });
});
