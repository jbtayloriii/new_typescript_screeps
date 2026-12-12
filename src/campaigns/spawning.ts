import { IntelMap } from "intel/types";
import { MyCreepSnapshot } from "snapshot/types";
import { WorldSnapshot } from "snapshot/world";
import { bodyCost, buildBody } from "spawning/body";
import { BodyPattern } from "tasks/types";
import { shortNumber } from "utils/string_utils";
import { Campaign, PlanNode, SpawnAllocation, SpawnSlot, UNIT_ROLES, UnitRole } from "./types";
import { meetingPointOf } from "./target";
import { drainSurvival } from "./kinds/starve";
import { missingRoles, unitBody, unitCreeps } from "./units";

/** `bases: 'auto'`: helpers must reach the meeting point within this many ticks. */
export const MAX_HELPER_TRAVEL = 300;
/** `bases: 'auto'`: helpers keep at least this much energy in storage. */
export const HELPER_STORAGE_RESERVE = 20000;
/** A helper gives at most this share of its spawn time to the campaign (the lead base has no limit). */
export const HELPER_SPAWN_SHARE = 0.5;
/** A slot this many ticks past its start that hasn't started spawning: plan again, maybe elsewhere. */
export const LATE_GRACE = 100;
/** Rough travel time per room on the way (a 1:1 MOVE creep crosses a room in about 50 ticks). */
export const TICKS_PER_ROOM = 50;
/** Rough time for a base to refill its whole energy capacity between spawns. */
export const REFILL_TICKS = 100;

/** What the campaign needs to know about a base to spawn there. */
export interface CampaignBase {
    readonly roomName: RoomName;
    readonly energyCapacity: number;
    readonly storageEnergy: number;
    readonly underAttack: boolean;
    /** Ticks until each of its spawns is free (0: idle). */
    readonly spawnBusy: readonly number[];
}

/** A base chosen to spawn for a campaign, with its travel time to the meeting point. */
export interface SpawnBaseChoice {
    readonly base: CampaignBase;
    readonly travel: number;
    /** Its share of spawn time: 1 for the lead base, HELPER_SPAWN_SHARE for helpers. */
    readonly share: number;
}

/** One creep the units need. */
export interface SpawnNeed {
    readonly unit: string;
    readonly role: UnitRole;
    readonly body: readonly BodyPartConstant[];
}

/** The body a role's creeps get in this deployment, built for `energy`, or null if it can't be. */
export function fixedBody(role: UnitRole, tough: boolean | undefined, energy: number): BodyPartConstant[] | null {
    return buildBody(unitBody(role, tough), energy);
}

/** A spawn request body that is exactly these parts, whatever the base could afford. */
export function exactBody(parts: readonly BodyPartConstant[]): BodyPattern {
    return { base: parts, pattern: [], maxRepeats: 0 };
}

/** Ticks from one room to another by a route avoiding other players' rooms; undefined if none. */
export function travelTicks(world: WorldSnapshot, intel: IntelMap, from: RoomName, to: RoomName): number | undefined {
    if (from === to) {
        return TICKS_PER_ROOM / 2;
    }
    const theirs = (room: RoomName) => {
        const owner = intel[room]?.controller?.owner;
        return owner !== undefined && owner !== world.myUsername;
    };
    const route = world.findRoute(from, to, theirs);
    return route ? route.length * TICKS_PER_ROOM : undefined;
}

/**
 * The bases that spawn for the campaign, and why the others don't. The lead base always does.
 * With `helpers: 'auto'`, every other base within MAX_HELPER_TRAVEL of `meetRoom`, not under
 * attack, with HELPER_STORAGE_RESERVE in storage, that can build at least one of the bodies;
 * with a list, those bases if they can build one and aren't under attack.
 */
export function spawnBases(c: Campaign, bases: readonly CampaignBase[], meetRoom: RoomName, bodyCosts: readonly number[],
    world: WorldSnapshot, intel: IntelMap): { chosen: SpawnBaseChoice[]; leftOut: { roomName: RoomName; reason: string }[] } {
    const chosen: SpawnBaseChoice[] = [];
    const leftOut: { roomName: RoomName; reason: string }[] = [];
    const lead = bases.find(b => b.roomName === c.leadBase);
    if (lead) {
        chosen.push({ base: lead, travel: travelTicks(world, intel, lead.roomName, meetRoom) ?? 0, share: 1 });
    }
    const auto = c.helpers === 'auto';
    const listed = auto ? [] : c.helpers;
    for (const roomName of listed) {
        if (!bases.some(b => b.roomName === roomName)) {
            leftOut.push({ roomName, reason: 'not a base' });
        }
    }
    const cheapest = bodyCosts.length > 0 ? Math.min(...bodyCosts) : 0;
    for (const base of bases) {
        if (base.roomName === c.leadBase || (!auto && !listed.includes(base.roomName))) {
            continue;
        }
        const travel = travelTicks(world, intel, base.roomName, meetRoom);
        const reason = travel === undefined ? 'no route to the meeting point'
            : auto && travel > MAX_HELPER_TRAVEL ? `${travel} ticks from the meeting point (over ${MAX_HELPER_TRAVEL})`
                : base.underAttack ? 'under attack'
                    : auto && base.storageEnergy < HELPER_STORAGE_RESERVE ? `storage ${shortNumber(base.storageEnergy)} under ${shortNumber(HELPER_STORAGE_RESERVE)}`
                        : base.energyCapacity < cheapest ? `${base.energyCapacity} energy capacity can't build any of the bodies (cheapest ${cheapest})`
                            : base.spawnBusy.length === 0 ? 'no spawns'
                                : undefined;
        if (reason) {
            leftOut.push({ roomName: base.roomName, reason });
        } else {
            chosen.push({ base, travel: travel!, share: HELPER_SPAWN_SHARE });
        }
    }
    return { chosen, leftOut };
}

export interface PlacedNeed extends SpawnNeed {
    readonly base: RoomName;
    readonly startAt: number;
    /** When it reaches the meeting point if it starts at `startAt`. */
    readonly arriveAt: number;
}

/**
 * Which base spawns each creep, and when (docs/CAMPAIGNS.md, "From several bases"). Pure.
 *
 * Longest spawn first, each creep goes to the base where it would reach the meeting point
 * earliest: when one of the base's spawns is free and its energy is back, plus the spawn time
 * (3 ticks a part), plus the travel. A helper's spawn is booked for the spawn time divided by its
 * share, so it gives the campaign at most that share of its time. Energy refills at the base's
 * capacity per REFILL_TICKS.
 *
 * Then, arriving together: the unit is ready when the last creep arrives (`readyAt`), and each
 * spawn's creeps start as late as they can and still be there by then, so none waits at the
 * meeting point using up its life. Creeps no base can build are `unplaced`.
 */
export function allocateSpawns(needs: readonly SpawnNeed[], choices: readonly SpawnBaseChoice[], tick: number):
    { placed: PlacedNeed[]; readyAt: number; unplaced: SpawnNeed[] } {
    const spawnFree = choices.map(ch => ch.base.spawnBusy.map(busy => tick + busy));
    const energyAt = choices.map(() => tick);
    const booked: { need: SpawnNeed; choice: number; spawn: number; start: number; ticks: number; arrive: number }[] = [];
    const unplaced: SpawnNeed[] = [];
    const order = [...needs].sort((a, b) => b.body.length - a.body.length);
    for (const need of order) {
        const cost = bodyCost(need.body);
        const ticks = need.body.length * CREEP_SPAWN_TIME;
        let best: { choice: number; spawn: number; start: number; arrive: number } | undefined;
        choices.forEach((ch, i) => {
            if (cost > ch.base.energyCapacity || spawnFree[i].length === 0) {
                return;
            }
            const spawn = spawnFree[i].indexOf(Math.min(...spawnFree[i]));
            const start = Math.max(spawnFree[i][spawn], energyAt[i]);
            const arrive = start + ticks + ch.travel;
            if (!best || arrive < best.arrive) {
                best = { choice: i, spawn, start, arrive };
            }
        });
        if (!best) {
            unplaced.push(need);
            continue;
        }
        const ch = choices[best.choice];
        spawnFree[best.choice][best.spawn] = best.start + Math.ceil(ticks / ch.share);
        energyAt[best.choice] = Math.max(energyAt[best.choice], best.start) + Math.ceil(cost * REFILL_TICKS / ch.base.energyCapacity);
        booked.push({ need, ...best, ticks });
    }
    const readyAt = booked.reduce((latest, b) => Math.max(latest, b.arrive), tick);

    // Latest starts: per spawn, from its last creep back, each finishing in time to arrive by readyAt.
    const placed: PlacedNeed[] = [];
    choices.forEach((ch, i) => {
        for (let spawn = 0; spawn < ch.base.spawnBusy.length; spawn++) {
            const onSpawn = booked.filter(b => b.choice === i && b.spawn === spawn).sort((a, b) => b.start - a.start);
            let latestEnd = readyAt - ch.travel;
            for (const b of onSpawn) {
                const startAt = Math.max(b.start, latestEnd - b.ticks);
                placed.push({ ...b.need, base: ch.base.roomName, startAt, arriveAt: startAt + b.ticks + ch.travel });
                // A helper keeps the rest of its share free before the next one.
                latestEnd = startAt - (Math.ceil(b.ticks / ch.share) - b.ticks);
            }
        }
    });
    placed.sort((a, b) => a.startAt - b.startAt || a.base.localeCompare(b.base));
    return { placed, readyAt, unplaced };
}

/** The creeps a node's units are missing (spawning ones count as there), with this deployment's bodies. */
export function nodeNeeds(c: Campaign, node: PlanNode, creeps: readonly MyCreepSnapshot[], bodyEnergy: number): SpawnNeed[] {
    return node.units.flatMap(unit => {
        const spec = c.units[unit];
        if (!spec) {
            return [];
        }
        return missingRoles(spec, unitCreeps(creeps, unit)).flatMap(role => {
            const body = fixedBody(role, spec.tough, bodyEnergy);
            return body ? [{ unit, role, body }] : [];
        });
    });
}

export interface SpawnPlanInput {
    readonly world: WorldSnapshot;
    readonly intel: IntelMap;
    readonly bases: readonly CampaignBase[];
    /** The campaign's creeps, spawning included. */
    readonly creeps: readonly MyCreepSnapshot[];
    readonly meetRoom: RoomName;
    readonly bodyEnergy: number;
}

/**
 * The node's spawn slots, kept up to date: slots whose creep has started spawning are dropped,
 * and the rest are planned again (`allocateSpawns`) when there are none yet, the missing creeps
 * no longer match them (one died while forming), one is LATE_GRACE past its start (its base was
 * busy), or one's base can no longer spawn for the campaign. `nextSlot` numbers new slots.
 */
export function maintainSpawns(c: Campaign, node: PlanNode, current: SpawnAllocation | undefined, nextSlot: number,
    input: SpawnPlanInput): { spawns: SpawnAllocation; nextSlot: number } {
    const tick = input.world.tick;
    const started = new Set(input.creeps.map(cr => cr.memory.slot).filter((s): s is string => s !== undefined));
    const slots = (current?.slots ?? []).filter(s => !started.has(s.id));
    const needs = nodeNeeds(c, node, input.creeps, input.bodyEnergy);
    const { chosen } = spawnBases(c, input.bases, input.meetRoom, needs.map(n => bodyCost(n.body)), input.world, input.intel);
    const key = (x: { unit: string; role: string }) => `${x.unit}/${x.role}`;
    const sameNeeds = [...needs.map(key)].sort().join() === [...slots.map(key)].sort().join();
    const fine = current !== undefined && sameNeeds
        && slots.every(s => tick <= s.startAt + LATE_GRACE && chosen.some(ch => ch.base.roomName === s.base));
    if (fine) {
        return { spawns: { ...current, slots }, nextSlot };
    }
    const { placed, readyAt } = allocateSpawns(needs, chosen, tick);
    const fresh: SpawnSlot[] = placed.map((p, i) => ({ id: `${nextSlot + i}`, unit: p.unit, role: p.role, base: p.base, startAt: p.startAt }));
    return { spawns: { plannedAt: tick, readyAt, slots: fresh }, nextSlot: nextSlot + fresh.length };
}

/** What `cmd.campaign.check` shows about spawning: lines to print, and problems that stop the campaign. */
export interface SpawnPreview {
    readonly lines: string[];
    readonly problems: string[];
}

/**
 * The spawning a deployment would start with (docs/CAMPAIGNS.md, "From several bases"): the fixed
 * bodies at the lead base's energy capacity, then for the first node that spawns, what each base
 * would spawn, when the units would be ready, and why other bases were left out. A role the lead
 * base can't build a body for is a problem, as is a creep no base can spawn.
 */
export function previewSpawns(c: Campaign, input: { world: WorldSnapshot; intel: IntelMap; bases: readonly CampaignBase[] }): SpawnPreview {
    const lead = input.bases.find(b => b.roomName === c.leadBase);
    if (!lead) {
        return { lines: [], problems: [`lead base ${c.leadBase} isn't one of your bases`] };
    }
    const energy = lead.energyCapacity;
    const problems: string[] = [];
    const bodies: string[] = [];
    const seen = new Set<string>();
    for (const spec of Object.values(c.units)) {
        for (const role of UNIT_ROLES) {
            const key = `${role}${spec.tough ? '+tough' : ''}`;
            if (!spec[role] || seen.has(key)) {
                continue;
            }
            seen.add(key);
            const body = fixedBody(role, spec.tough, energy);
            if (body) {
                bodies.push(`${key} ${body.length} parts (${shortNumber(bodyCost(body))})`);
            } else {
                problems.push(`${c.leadBase}'s ${energy} energy capacity can't build a ${key} body`);
            }
        }
    }
    const lines = [`bodies at ${c.leadBase}'s ${energy} energy: ${bodies.length > 0 ? bodies.join(', ') : 'none'}`];
    for (const starve of c.plan.nodes.filter(n => n.kind === 'starve')) {
        const survival = drainSurvival(c, starve, spec => fixedBody('healer', spec.tough, energy));
        if (survival.line) {
            lines.push(survival.line);
        }
        if (survival.problem) {
            problems.push(survival.problem);
        }
    }

    const startAt = Math.max(0, c.plan.nodes.findIndex(n => n.id === c.plan.start));
    const node = [...c.plan.nodes.slice(startAt), ...c.plan.nodes.slice(0, startAt)].find(n => n.units.length > 0);
    if (!node) {
        return { lines, problems };
    }
    const meet = meetingPointOf(c);
    const tick = input.world.tick;
    const needs = nodeNeeds(c, node, [], energy);
    const { chosen, leftOut } = spawnBases(c, input.bases, meet?.roomName ?? c.targetRoom, needs.map(n => bodyCost(n.body)), input.world, input.intel);
    const { placed, readyAt, unplaced } = allocateSpawns(needs, chosen, tick);
    const to = meet ? 'the meeting point' : `${c.targetRoom} (no meeting point yet)`;
    lines.push(`spawning for ${node.id}: ready ~${readyAt - tick} ticks after start, at ${to}`);
    for (const ch of chosen) {
        const counts = new Map<string, number>();
        for (const p of placed.filter(x => x.base === ch.base.roomName)) {
            counts.set(p.role, (counts.get(p.role) ?? 0) + 1);
        }
        const what = counts.size > 0 ? [...counts].map(([role, n]) => `${n} ${role}`).join(', ') : 'nothing';
        const kind = ch.share < 1 ? `helper, up to ${Math.round(ch.share * 100)}% of its spawn time` : 'lead';
        lines.push(`  ${ch.base.roomName} (${kind}, ~${ch.travel} ticks away): ${what}`);
    }
    for (const out of leftOut) {
        lines.push(`  left out: ${out.roomName} (${out.reason})`);
    }
    problems.push(...unplaced.map(n => `no base can spawn the ${n.role} for ${n.unit} (${shortNumber(bodyCost(n.body))} energy)`));
    return { lines, problems };
}
