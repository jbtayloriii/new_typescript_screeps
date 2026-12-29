import { Intent } from "intents/types";
import { chooseStructure, CombatTarget } from "military/combat";
import { RETREAT_BELOW, RETREAT_RECOVER } from "military/squads";
import { COHESION_RANGE, squadHealth } from "military/squad_task";
import { getRange } from "snapshot/queries";
import { MyCreepSnapshot, Pos, RoomSnapshot } from "snapshot/types";
import { acrossBorder, sideOfTile, worldRange } from "../room_edges";
import { objectivesFor, objectivesLeft } from "../target";
import { Campaign, NodeRun, PlanNode, UnitRole } from "../types";
import { nodeCreeps, roleOf } from "../units";
import { act, holdAt, nearbyThreat } from "./moves";
import { Advance, meetingPos, RunContext, StepRuntime, targetCenter } from "./runtime";
import { drainPosts, healInPlace } from "./starve";

/** A retreat counts as progress if what's left to break dropped by this share since the last one. */
export const MIN_PROGRESS = 0.05;
/** This many retreats in a row without progress, and the attack gives up (`failed`). */
export const MAX_STALLED_RETREATS = 3;
/** A member in the target room below this share of its hits pulls back out of the room to heal... */
export const PULLBACK_BELOW = 0.5;
/** ...and goes back in once healed to this share. */
export const PULLBACK_RECOVER = 0.9;
/** A member in the target room below this share with no healer in reach makes the whole unit retreat. */
export const CRITICAL_BELOW = 0.3;
/** A healer reaches a creep this close (ranged heal). */
export const HEAL_REACH = 3;
/** Going back in after a retreat needs this many ticks of fighting left after the walk in. */
export const MIN_FIGHT_TICKS = 300;

export interface AttackState {
    readonly mode: 'engage' | 'retreat';
    readonly retreats: number;
    /** Retreats in a row without progress. */
    readonly stalls: number;
    /** Hits left to break (see `hitsLeft`) at the start, then at the last retreat. */
    readonly hits?: number;
    /**
     * The members' total max hits when this engagement began. Health while engaged is measured
     * against it, so a member that dies counts as 0 hits rather than raising the average.
     */
    readonly strength?: number;
    /** Members pulled back out of the room to heal (comma-joined names). */
    readonly pulled?: string;
    /** Why the last retreat started, for `show` and the panel. */
    readonly why?: string;
}

const INITIAL: AttackState = { mode: 'engage', retreats: 0, stalls: 0 };

const fraction = (c: MyCreepSnapshot) => c.hits / c.hitsMax;
const isHealer = (c: MyCreepSnapshot) => roleOf(c) === 'healer';

function namesOf(list: string | undefined): Set<string> {
    return new Set((list ?? '').split(',').filter(n => n !== ''));
}

function totalHitsMax(members: readonly MyCreepSnapshot[]): number {
    return members.reduce((sum, m) => sum + m.hitsMax, 0);
}

/** The members' hits against the engagement's strength: members lost since it began count as 0. */
export function engagedHealth(alive: readonly MyCreepSnapshot[], strength: number): number {
    return strength <= 0 ? 1 : Math.min(1, alive.reduce((sum, m) => sum + m.hits, 0) / strength);
}

/**
 * A member in the target room below CRITICAL_BELOW that no healer can reach: not a healer
 * itself, and no other healer within HEAL_REACH in its room.
 */
export function stranded(alive: readonly MyCreepSnapshot[], targetRoom: RoomName): MyCreepSnapshot | undefined {
    return alive.find(m => m.pos.roomName === targetRoom && fraction(m) < CRITICAL_BELOW && !isHealer(m)
        && !alive.some(h => h !== m && isHealer(h) && h.pos.roomName === m.pos.roomName && getRange(h.pos, m.pos) <= HEAL_REACH));
}

/**
 * The members pulled back after this tick (comma-joined, sorted): one in the target room below
 * PULLBACK_BELOW pulls back, and stays back until PULLBACK_RECOVER. None without a healer alive:
 * nobody would heal them.
 */
export function nextPulled(before: string | undefined, alive: readonly MyCreepSnapshot[], targetRoom: RoomName): string {
    if (!alive.some(isHealer)) {
        return '';
    }
    const pulled = namesOf(before);
    return alive
        .filter(m => pulled.has(m.name) ? fraction(m) < PULLBACK_RECOVER : m.pos.roomName === targetRoom && fraction(m) < PULLBACK_BELOW)
        .map(m => m.name)
        .sort()
        .join(',');
}

/** Ticks from the meeting point to where the units fight (1 a tile: full-speed bodies on plains). */
export function walkInTicks(c: Campaign): number {
    return worldRange(meetingPos(c), focus(c));
}

/**
 * Why the units are too old to go back in, or undefined: the oldest member must outlive the
 * walk in plus MIN_FIGHT_TICKS.
 */
export function tooOld(alive: readonly MyCreepSnapshot[], c: Campaign): string | undefined {
    if (alive.length === 0) {
        return undefined;
    }
    const lowest = Math.min(...alive.map(m => m.ticksToLive ?? CREEP_LIFE_TIME));
    const walk = walkInTicks(c);
    return lowest < walk + MIN_FIGHT_TICKS
        ? `too old to go back in (${lowest} ticks to live; ${walk} to walk in + ${MIN_FIGHT_TICKS} to fight)` : undefined;
}

/** Leaders: fighters before dismantlers before healers, then by name, so it's stable. */
const LEAD_ORDER: readonly (UnitRole | undefined)[] = ['melee', 'ranged', 'dismantler', 'healer', undefined];

export function chooseLeader(members: readonly MyCreepSnapshot[]): MyCreepSnapshot | undefined {
    return [...members].sort((a, b) =>
        LEAD_ORDER.indexOf(roleOf(a)) - LEAD_ORDER.indexOf(roleOf(b)) || a.name.localeCompare(b.name))[0];
}

/** What's left to break, from the target record: objectives (with their ramparts) and the breach. */
export function hitsLeft(c: Campaign): number {
    const target = c.target;
    if (!target) {
        return 0;
    }
    const objectives = objectivesLeft(target).reduce((sum, o) => sum + o.hits + (o.rampartHits ?? 0), 0);
    return objectives + (target.breach?.barriers ?? []).reduce((sum, b) => sum + b.hits, 0);
}

/**
 * The structure to hit next, in a visible target room: the first barrier of the breach still
 * standing (everyone on the same one), else the goal's objectives by priority (towers, spawns,
 * extensions, the rest), closest first.
 */
export function structureTarget(pos: Pos, room: RoomSnapshot, c: Campaign): CombatTarget | null {
    for (const b of c.target?.breach?.barriers ?? []) {
        const s = room.structures.find(s => s.pos.x === b.x && s.pos.y === b.y && s.structureType === b.type);
        if (s) {
            return { id: s.id, pos: s.pos, kind: 'structure' };
        }
    }
    return chooseStructure(pos, objectivesFor(c.goal, room));
}

/** Where the leader heads: the first barrier of the breach, else an objective, else the room's middle. */
export function focus(c: Campaign): Pos {
    const first = c.target?.breach?.barriers[0] ?? (c.target ? objectivesLeft(c.target)[0] : undefined);
    return first ? { x: first.x, y: first.y, roomName: c.targetRoom } : targetCenter(c);
}

function isOnEdge(pos: Pos): boolean {
    return pos.x === 0 || pos.y === 0 || pos.x === 49 || pos.y === 49;
}

/**
 * `attack`: today's squad fighting, aimed at the campaign's objectives. Once its units are
 * formed they move out from the meeting point together (the leader waits for stragglers outside
 * the target room); in the target room fighters take hostile creeps within SELF_DEFENSE_RANGE
 * first (ones further off may be behind the walls), then the breach in order, then the
 * objectives, and dismantlers take the structures. A member below PULLBACK_BELOW pulls back out
 * of the room to heal (see `pullback`). The whole unit falls back to the meeting point (with a
 * healer to heal them) below RETREAT_BELOW of its strength, or when a member below CRITICAL_BELOW
 * has no healer in reach, and goes in again at RETREAT_RECOVER.
 *
 * `success` once a visible target has no objectives left. `failed` when its units are all gone,
 * after MAX_STALLED_RETREATS retreats in a row without breaking MIN_PROGRESS of what's left, or
 * when they're too old to go back in after a retreat.
 */
export const attackStep: StepRuntime = {
    advance: (node, run, c, ctx) => advanceAssault(node, run, c, ctx),

    decide(_node, run, c, creeps, ctx) {
        const state = assaultState(run);
        const members = creeps.filter(m => !m.spawning);
        if (!run.formed || state.mode === 'retreat') {
            return holdAt(members, meetingPos(c), ctx.world);
        }
        const { fighting, intents } = pullback(members, state, c);
        const leader = chooseLeader(fighting);
        if (!leader) {
            return intents;
        }
        const goal = focus(c);
        for (const m of fighting) {
            const room = ctx.world.getRoom(m.pos.roomName);
            if (m.pos.roomName === c.targetRoom && room) {
                const creep = roleOf(m) === 'dismantler' ? null : nearbyThreat(m, ctx.world);
                const target = creep ?? structureTarget(m.pos, room, c);
                // Healers heal everyone in the room, members pulling back included.
                intents.push(...act(m, target, members, ctx.world, m === leader ? goal : leader.pos));
            } else {
                intents.push(...moveOut(m, leader, fighting, goal, ctx));
            }
        }
        return intents;
    },
};

export function assaultState(run: NodeRun): AttackState {
    return (run.state as unknown as AttackState | undefined) ?? INITIAL;
}

/**
 * Where pulled back members heal: across the border from the entrance's best drain tile (the
 * one farthest from the towers), two tiles in, out of the towers' reach and off the exit tiles.
 */
export function pullbackPost(c: Campaign): Pos {
    const post = drainPosts(c)[0];
    const side = sideOfTile(post.x, post.y);
    return (side && acrossBorder(post.roomName, side, post, 2)) || meetingPos(c);
}

/**
 * The members that heal instead of fighting this tick, and what they do: the pulled back ones,
 * plus a medic (the first healer by name that isn't pulled back) when none of them can heal. They
 * go to `pullbackPost`, and the healers among them heal there: themselves first, then the most
 * hurt in reach. The rest fight.
 */
export function pullback(members: readonly MyCreepSnapshot[], state: AttackState, c: Campaign): { fighting: MyCreepSnapshot[]; intents: Intent[] } {
    const pulled = namesOf(state.pulled);
    const resting = members.filter(m => pulled.has(m.name));
    if (resting.length === 0) {
        return { fighting: [...members], intents: [] };
    }
    if (!resting.some(isHealer)) {
        const medic = members.filter(m => isHealer(m) && !pulled.has(m.name)).sort((a, b) => a.name.localeCompare(b.name))[0];
        if (medic) {
            resting.push(medic);
        }
    }
    const post = pullbackPost(c);
    const intents = resting.flatMap(m => {
        const heal = healInPlace(m, resting);
        const there = m.pos.roomName === post.roomName && getRange(m.pos, post) <= 1;
        return there ? heal : [...heal, { kind: 'move' as const, creepName: m.name, target: post, range: 1 }];
    });
    return { fighting: members.filter(m => !resting.includes(m)), intents };
}

/**
 * The advance `attack` and `dismantle` share: `success` once a visible target has no objectives
 * left; `failed` once the units are gone (or `lost` says why, e.g. no dismantlers left), after
 * MAX_STALLED_RETREATS retreats without progress, or when they're too old to go back in (see
 * `tooOld`). Otherwise, with a healer alive: retreat below RETREAT_BELOW of the engagement's
 * strength or when a member is `stranded`, go back in at RETREAT_RECOVER; while engaged, pull
 * hurt members back (see `nextPulled`).
 */
export function advanceAssault(node: PlanNode, run: NodeRun, c: Campaign, ctx: RunContext,
    lost?: (members: readonly MyCreepSnapshot[]) => string | undefined): Advance {
    const state = assaultState(run);
    const room = ctx.world.getRoom(c.targetRoom);
    if (room && objectivesFor(c.goal, room).length === 0) {
        return { outcome: 'success' };
    }
    const members = nodeCreeps(ctx.creeps, node);
    if (run.formed && members.length === 0) {
        return { outcome: 'failed', note: 'units lost' };
    }
    if (!run.formed) {
        return {};
    }
    const why = lost?.(members);
    if (why) {
        return { outcome: 'failed', note: why };
    }
    const alive = members.filter(m => !m.spawning);
    const hits = state.hits ?? hitsLeft(c);
    const healed = alive.some(isHealer);
    if (state.mode === 'retreat') {
        const old = tooOld(alive, c);
        if (old) {
            return { outcome: 'failed', note: old };
        }
        if (squadHealth(alive) >= RETREAT_RECOVER || !healed) {
            return { state: { ...state, mode: 'engage', hits, strength: totalHitsMax(alive), pulled: '' } };
        }
        return { state: { ...state, hits } };
    }
    const strength = state.strength ?? totalHitsMax(alive);
    const health = engagedHealth(alive, strength);
    const alone = healed ? stranded(alive, c.targetRoom) : undefined;
    if (healed && (health < RETREAT_BELOW || alone)) {
        const left = hitsLeft(c);
        const stalls = left < hits * (1 - MIN_PROGRESS) ? 0 : state.stalls + 1;
        if (stalls >= MAX_STALLED_RETREATS) {
            return { outcome: 'failed', note: `${stalls} retreats without progress` };
        }
        const reason = alone
            ? `${alone.name} at ${Math.round(100 * fraction(alone))}% with no healer in reach`
            : `${Math.round(100 * health)}% of the strength it went in with`;
        return { state: { mode: 'retreat', retreats: state.retreats + 1, stalls, hits: left, strength, pulled: '', why: reason } };
    }
    return { state: { ...state, hits, strength, pulled: nextPulled(state.pulled, alive, c.targetRoom) } };
}

/**
 * A member outside the target room, moving out together: the leader heads for `goal`, but waits
 * for stragglers (unless it's on an exit tile); the others follow it. All fight back on the way.
 * Range counts across room borders, and members already in the target room are ahead, not
 * stragglers: the leader goes in after them.
 */
export function moveOut(m: MyCreepSnapshot, leader: MyCreepSnapshot, members: readonly MyCreepSnapshot[], goal: Pos, ctx: RunContext): Intent[] {
    const threat = roleOf(m) === 'dismantler' ? null : nearbyThreat(m, ctx.world);
    if (m !== leader) {
        return act(m, threat, members, ctx.world, leader.pos);
    }
    const ahead = members.some(o => o.pos.roomName === goal.roomName);
    const straggler = !ahead && members.some(o => o !== leader && worldRange(o.pos, leader.pos) > COHESION_RANGE);
    const waiting = straggler && !isOnEdge(leader.pos);
    return act(m, threat, members, ctx.world, waiting ? null : goal);
}
