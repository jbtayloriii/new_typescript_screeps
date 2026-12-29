import { harvestDanger, LOOSE_POWER_MIN } from "directives/power_harvest_phases";
import { Directive } from "directives/types";
import {
    exitsHome, HAULER_CAPACITY, haulersFor, MAX_POWER_HAULERS, PAIR_DAMAGE, PAIR_SPAWN_TICKS,
    POWER_ATTACKER_BODY, POWER_HAULER_BODY, POWER_HEALER_BODY,
} from "highways/harvest";
import { nextExit } from "highways/highways";
import { actOrApproach } from "intents/helpers";
import { Intent } from "intents/types";
import { findClosestByRange, getMyStructures, getRange, powerIn } from "snapshot/queries";
import { MyCreepSnapshot, Pos } from "snapshot/types";
import { decideRecycle } from "./creep_assignment";
import { myStorage } from "./fill_task";
import { PowerHarvestTaskMemory, SpawnRequest, TaskContext, TaskDefinition } from "./types";

/** A new pair's healer: below the base's own economy, above remote mining. */
export const HARVEST_PAIR_PRIORITY = 45;
/** The healer's attacker, and haulers: someone (or the power) is already waiting for them. */
export const HARVEST_URGENT_PRIORITY = 88;

/** Pairs are asked for until they should do this much more damage than the bank has hits. */
const DAMAGE_MARGIN = 1.05;
/** A pair with less time than this at the bank isn't worth spawning. */
const MIN_WORK_TICKS = 200;
/** Extra ticks for haulers to get there before the bank breaks. */
const HAULER_LEAD = 100;
/** Haulers wait this close to the bank, out of the pairs' way. */
const HAULER_WAIT_RANGE = 5;

export interface Pair {
    readonly id: number;
    readonly attacker?: MyCreepSnapshot;
    readonly healer?: MyCreepSnapshot;
}

/** A harvest that's ready to run: `planHarvestPhase` fills in the stations on its first tick. */
type Harvest = Directive & Required<Pick<Directive, 'bank' | 'highway' | 'stations'>>;

function harvestOf(task: PowerHarvestTaskMemory, ctx: TaskContext): Harvest | undefined {
    const d = ctx.directives[task.directiveId];
    return d?.bank && d.highway && d.stations ? d as Harvest : undefined;
}

/** The living pairs, spawning included, whole or not. */
export function harvestPairs(creeps: readonly MyCreepSnapshot[]): Pair[] {
    const ids = [...new Set(creeps.flatMap(c => c.memory.pair !== undefined ? [c.memory.pair] : []))].sort((a, b) => a - b);
    return ids.map(id => ({
        id,
        attacker: creeps.find(c => c.memory.pair === id && c.memory.role === 'powerAttacker'),
        healer: creeps.find(c => c.memory.pair === id && c.memory.role === 'powerHealer'),
    }));
}

function life(creep: MyCreepSnapshot): number {
    return creep.ticksToLive ?? CREEP_LIFE_TIME;
}

function travelTicks(d: Harvest): number {
    return d.highway.ticks + Math.max(...d.stations.map(s => s.ticks));
}

function station(d: Harvest, pair: number) {
    return d.stations[pair % d.stations.length];
}

/** Ticks a pair can still work at the bank: what's left of its life, and the bank's, after the walk there. */
function workTicks(d: Harvest, pair: Pair, tick: number): number {
    const left = (creep: MyCreepSnapshot | undefined, tile: { x: number, y: number }) => {
        if (!creep) return 0;
        const walk = creep.pos.roomName === d.targetRoom ? getRange(creep.pos, { ...tile, roomName: d.targetRoom }) : travelTicks(d);
        return Math.min(life(creep), d.bank.decaysAt - tick) - walk;
    };
    const { attacker, healer } = station(d, pair.id);
    return Math.max(0, Math.min(left(pair.attacker, attacker), left(pair.healer, healer)));
}

/** True while a pair stands where it works, attacker next to the bank and healer next to it. */
function isWorking(d: Harvest, pair: Pair): boolean {
    const { attacker, healer } = station(d, pair.id);
    return isAt(pair.attacker, { ...attacker, roomName: d.targetRoom }) && isAt(pair.healer, { ...healer, roomName: d.targetRoom });
}

function isAt(creep: MyCreepSnapshot | undefined, tile: Pos): boolean {
    return creep !== undefined && getRange(creep.pos, tile) === 0;
}

/**
 * Breaks a power bank and brings its power home. Runs a powerHarvest directive, whose phase and what
 * was last seen of the bank are kept up to date by `planHarvestPhase`.
 * - Pairs: an attacker and a healer that heals what the bank does back to it, each pair at its own
 *   station. New ones are asked for, one at a time and as stations allow, until the living pairs
 *   should break the bank; a station's next pair comes when its old one is about to die.
 * - Haulers: enough for all the power, spawned so they arrive as the bank breaks.
 * - Everyone follows the directive's saved path out and back. Creeps with nothing left to do go home
 *   to be recycled.
 */
export const powerHarvestTask: TaskDefinition<PowerHarvestTaskMemory> = {
    getSpawnRequests(task, ctx) {
        const d = harvestOf(task, ctx);
        if (!d) {
            return [];
        }
        const haulers = ctx.creeps.filter(c => c.memory.role === 'powerHauler');
        const hauler: SpawnRequest = { taskName: task.name, priority: HARVEST_URGENT_PRIORITY, body: POWER_HAULER_BODY, memory: { role: 'powerHauler' } };
        if (d.harvestPhase === 'hauling') {
            const loose = d.loosePower ?? 0;
            const empty = haulers.filter(c => powerIn(c) === 0 && canMakeTrip(c, d)).length;
            const missing = loose < LOOSE_POWER_MIN ? 0 : Math.min(haulersFor(loose) - empty, MAX_POWER_HAULERS - haulers.length);
            return Array<SpawnRequest>(Math.max(0, missing)).fill(hauler);
        }

        const tick = ctx.world.tick;
        const travel = travelTicks(d);
        const requests: SpawnRequest[] = [];
        const pairs = harvestPairs(ctx.creeps);
        const request = (role: 'powerAttacker' | 'powerHealer', pair: number, priority: number): SpawnRequest =>
            ({ taskName: task.name, priority, body: role === 'powerAttacker' ? POWER_ATTACKER_BODY : POWER_HEALER_BODY, memory: { role, pair } });

        // Half a pair gets its other half first, if it will live to use it.
        const incomplete = pairs.find(p => !(p.attacker && p.healer) && canStillPair(p, travel));
        const damage = PAIR_DAMAGE * pairs.reduce((sum, p) => sum + workTicks(d, p, tick), 0);
        if (incomplete) {
            requests.push(request(incomplete.attacker ? 'powerHealer' : 'powerAttacker', incomplete.id, HARVEST_URGENT_PRIORITY));
        } else if (damage < d.bank.hits * DAMAGE_MARGIN && d.bank.decaysAt - tick > PAIR_SPAWN_TICKS + travel + MIN_WORK_TICKS) {
            const n = d.stations.length;
            // A station is free again once its pair will be dead when the next one gets there.
            const taken = new Set(pairs.filter(p => p.attacker && p.healer && Math.min(life(p.attacker), life(p.healer)) > PAIR_SPAWN_TICKS + travel)
                .map(p => p.id % n));
            const free = d.stations.findIndex((_, i) => !taken.has(i));
            if (free >= 0) {
                let id = free;
                while (pairs.some(p => p.id === id)) id += n;
                requests.push(request('powerHealer', id, HARVEST_PAIR_PRIORITY));
            }
        }

        const working = pairs.filter(p => isWorking(d, p)).length;
        const wanted = haulersFor(d.bank.power);
        const spawns = Math.max(1, getMyStructures(ctx.home, STRUCTURE_SPAWN).length);
        const lead = travel + Math.ceil(wanted / spawns) * MAX_CREEP_SIZE * CREEP_SPAWN_TIME + HAULER_LEAD;
        if (working > 0 && damage >= d.bank.hits && d.bank.hits / (PAIR_DAMAGE * working) <= lead) {
            requests.push(...Array<SpawnRequest>(Math.max(0, wanted - haulers.length)).fill(hauler));
        }
        return requests;
    },

    decide(task, ctx) {
        const d = harvestOf(task, ctx);
        if (!d) {
            return [];
        }
        const intents: Intent[] = [];
        for (const pair of harvestPairs(ctx.creeps)) {
            const members = [pair.attacker, pair.healer].filter((c): c is MyCreepSnapshot => c !== undefined && !c.spawning);
            const whole = pair.attacker !== undefined && pair.healer !== undefined;
            if (d.harvestPhase === 'hauling' || (!whole && !canStillPair(pair, travelTicks(d)))) {
                members.forEach(c => intents.push(...goHome(c, d, ctx)));
            } else {
                intents.push(...decidePair(pair, d, ctx));
            }
        }
        for (const creep of ctx.creeps) {
            if (creep.memory.role === 'powerHauler' && !creep.spawning) {
                intents.push(...decideHauler(creep, d, ctx));
            }
        }
        return intents;
    },

    isDone(task, ctx) {
        return ctx.directives[task.directiveId]?.status !== 'active';
    },
};

/** Whether half a pair lives long enough to be worth a new partner. */
function canStillPair(pair: Pair, travel: number): boolean {
    const alone = pair.attacker ?? pair.healer;
    return alone !== undefined && life(alone) > PAIR_SPAWN_TICKS + travel + MIN_WORK_TICKS;
}

/** Whether a hauler has time to fetch another load. */
function canMakeTrip(creep: MyCreepSnapshot, d: Harvest): boolean {
    const travel = travelTicks(d);
    return life(creep) > (creep.pos.roomName === d.targetRoom ? travel : 2 * travel) + HAULER_LEAD;
}

/** Follows the saved path out, then heads for `target` in the bank's room. */
function goOut(creep: MyCreepSnapshot, d: Harvest, target: Pos, range: number): Intent {
    const exit = nextExit(creep.pos, d.targetRoom, d.highway.exits);
    return { kind: 'move', creepName: creep.name, target: exit ?? target, range: exit ? 0 : range };
}

/** Follows the saved path home; there, haulers unload and everyone is recycled. */
function goHome(creep: MyCreepSnapshot, d: Harvest, ctx: TaskContext): Intent[] {
    const exit = nextExit(creep.pos, ctx.home.name, exitsHome(d.highway.exits));
    return exit ? [{ kind: 'move', creepName: creep.name, target: exit, range: 0 }] : decideRecycle(creep, ctx.home);
}

/** Each half walks to its station by itself. The attacker only hits with its healer in place. */
function decidePair(pair: Pair, d: Harvest, ctx: TaskContext): Intent[] {
    const intents: Intent[] = [];
    const tiles = station(d, pair.id);
    const { attacker, healer } = pair;
    for (const [creep, tile] of [[attacker, tiles.attacker], [healer, tiles.healer]] as const) {
        const pos = { ...tile, roomName: d.targetRoom };
        if (!creep || creep.spawning || isAt(creep, pos)) {
            continue;
        }
        // The pair before may still be there: wait nearby, out of the way.
        const taken = ctx.creeps.some(c => c.name !== creep.name && isAt(c, pos));
        intents.push(goOut(creep, d, pos, taken ? HAULER_WAIT_RANGE : 0));
    }
    // Healing every tick, not just when hurt: the bank's hit back lands in the same tick.
    if (healer && attacker && !healer.spawning && getRange(healer.pos, attacker.pos) <= 1) {
        intents.push({ kind: 'heal', creepName: healer.name, targetId: attacker.id });
    }
    if (attacker && isWorking(d, pair) && attacker.hits >= attacker.hitsMax / 2) {
        intents.push({ kind: 'attack', creepName: attacker.name, targetId: d.bank.id });
    }
    return intents;
}

function decideHauler(creep: MyCreepSnapshot, d: Harvest, ctx: TaskContext): Intent[] {
    const carried = powerIn(creep);
    const bank = { x: d.bank.x, y: d.bank.y, roomName: d.targetRoom };
    const room = ctx.world.getRoom(d.targetRoom);
    if (creep.pos.roomName === ctx.home.name && carried > 0) {
        const storage = myStorage(ctx.home);
        return storage ? [actOrApproach(creep.pos, storage.pos, {
            kind: 'transfer', creepName: creep.name, targetId: storage.id as Id<StructureStorage>, resource: RESOURCE_POWER,
        })] : [];
    }
    if (d.harvestPhase !== 'hauling') {
        return [goOut(creep, d, bank, HAULER_WAIT_RANGE)];
    }
    if (creep.store.freeCapacity === 0 || (carried > 0 && harvestDanger(d, room)) || (carried === 0 && !canMakeTrip(creep, d))) {
        return goHome(creep, d, ctx);
    }
    if (creep.pos.roomName !== d.targetRoom || !room) {
        // On the way out for a load, or on the way home with part of one.
        return carried > 0 || (d.loosePower ?? 0) < LOOSE_POWER_MIN ? goHome(creep, d, ctx) : [goOut(creep, d, bank, 1)];
    }
    const holders = [...room.ruins, ...room.tombstones].filter(r => powerIn(r) > 0)
        .map(r => ({ pos: r.pos, action: { kind: 'withdraw', creepName: creep.name, targetId: r.id, resource: RESOURCE_POWER } as const }));
    const drops = room.droppedResources.filter(r => r.resourceType === RESOURCE_POWER)
        .map(r => ({ pos: r.pos, action: { kind: 'pickup', creepName: creep.name, targetId: r.id } as const }));
    const load = findClosestByRange(creep.pos, [...holders, ...drops]);
    return load ? [actOrApproach(creep.pos, load.pos, load.action)] : goHome(creep, d, ctx);
}

/** One line for the tasks panel. */
export function harvestStatus(task: PowerHarvestTaskMemory, ctx: TaskContext): string | undefined {
    const d = harvestOf(task, ctx);
    if (!d) {
        return undefined;
    }
    if (d.harvestPhase === 'hauling') {
        const carried = ctx.creeps.reduce((sum, c) => sum + powerIn(c), 0);
        return `hauling, ${d.loosePower ?? 0} left, ${carried} carried, ${d.powerHome ?? 0} home`;
    }
    const working = harvestPairs(ctx.creeps).filter(p => isWorking(d, p)).length;
    return `bank ${Math.ceil(100 * d.bank.hits / POWER_BANK_HITS)}%, ${working} pair${working === 1 ? '' : 's'} on it`;
}
