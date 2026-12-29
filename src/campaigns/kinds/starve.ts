import { towerDamageAt } from "defense/safe_mode";
import { Intent } from "intents/types";
import { getRange } from "snapshot/queries";
import { MyCreepSnapshot, Pos, RoomSnapshot } from "snapshot/types";
import { acrossBorder, sideOfTile, sideToward, tileFromSide } from "../room_edges";
import { entranceOf } from "../target";
import { Campaign, PlanNode, UnitSpec } from "../types";
import { nodeCreeps } from "../units";
import { holdAt } from "./moves";
import { Advance, meetingPos, RunContext, StepRuntime } from "./runtime";

/** `emptyBelow` default: every tower under this much energy counts as drained. */
export const DEFAULT_EMPTY_BELOW = 100;
/** `window` default: no new low in tower energy for this many ticks, and it's `stalled`. */
export const DEFAULT_WINDOW = 300;
/** In the room this many ticks without a shot at it, and it's `ignored`. */
export const IGNORE_AFTER = 50;
/** A creep in the room below this share of its hits steps out to heal... */
export const STEP_OUT_BELOW = 0.5;
/** ...and goes back in once healed to this share. */
export const STEP_IN_ABOVE = 0.9;

/** Step state: plain JSON, so the resting creeps are a comma-joined list. (A type, not an interface, so it fits `StepState`.) */
export type StarveState = {
    /** Creeps healing outside the room (comma-joined names). */
    readonly resting: string;
    /** Ticks with any of its creeps in the room. */
    readonly exposed: number;
    /** True once a tower shot at it (tower energy fell, or a creep in the room took damage). */
    readonly fired: boolean;
    /** Towers' total energy: first seen, last seen, and the lowest so far and when. */
    readonly start?: number;
    readonly last?: number;
    readonly best?: number;
    readonly bestAt?: number;
};

const INITIAL: StarveState = { resting: '', exposed: 0, fired: false };

function starveState(state: unknown): StarveState {
    return (state as StarveState | undefined) ?? INITIAL;
}

function restingOf(state: StarveState): Set<string> {
    return new Set(state.resting.split(',').filter(n => n !== ''));
}

const fraction = (c: MyCreepSnapshot) => c.hits / c.hitsMax;

/** Their towers' total energy and their storage and terminal's, in a visible room. */
export function towerEnergy(room: RoomSnapshot): { towers: number; energy: number; low: (below: number) => boolean; stored: number } {
    const towers = room.structures.filter(s => s.structureType === STRUCTURE_TOWER && s.owner === 'other');
    const stored = room.structures
        .filter(s => (s.structureType === STRUCTURE_STORAGE || s.structureType === STRUCTURE_TERMINAL) && s.owner === 'other')
        .reduce((sum, s) => sum + (s.store?.energy ?? 0), 0);
    return {
        towers: towers.length,
        energy: towers.reduce((sum, t) => sum + (t.store?.energy ?? 0), 0),
        low: below => towers.every(t => (t.store?.energy ?? 0) < below),
        stored,
    };
}

/** Where the creeps stand in the room: the target record's drain tiles, else one in from the middle of the entrance side. */
export function drainPosts(c: Campaign): Pos[] {
    const tiles = c.target?.drainTiles ?? [];
    if (tiles.length > 0) {
        return tiles.map(t => ({ ...t, roomName: c.targetRoom }));
    }
    const entrance = entranceOf(c);
    const side = entrance !== 'any' ? entrance : sideToward(c.targetRoom, meetingPos(c).roomName) ?? 'left';
    return [{ ...tileFromSide(side, 1, 25), roomName: c.targetRoom }];
}

/** Where a creep rests: across the border from its post, out of the towers' reach (the post itself if there's no side). */
export function restPost(post: Pos): Pos {
    const side = sideOfTile(post.x, post.y);
    return (side && acrossBorder(post.roomName, side, post)) || post;
}

/** Heal in place, never moving for it: itself if hurt, else the most hurt in reach (1 to heal, 3 to heal from range). */
export function healInPlace(creep: MyCreepSnapshot, group: readonly MyCreepSnapshot[]): Intent[] {
    if ((creep.activeParts[HEAL] ?? 0) === 0) {
        return [];
    }
    if (creep.hits < creep.hitsMax) {
        return [{ kind: 'heal', creepName: creep.name, targetId: creep.id }];
    }
    const patient = group
        .filter(o => o !== creep && !o.spawning && o.hits < o.hitsMax && o.pos.roomName === creep.pos.roomName && getRange(o.pos, creep.pos) <= 3)
        .sort((a, b) => fraction(a) - fraction(b) || a.name.localeCompare(b.name))[0];
    if (!patient) {
        return [];
    }
    return [{ kind: getRange(patient.pos, creep.pos) <= 1 ? 'heal' : 'rangedHeal', creepName: creep.name, targetId: patient.id }];
}

/** The creeps resting after this tick: hurt ones in the room step out, healed ones go back in. */
function nextResting(state: StarveState, alive: readonly MyCreepSnapshot[], targetRoom: RoomName): string {
    const before = restingOf(state);
    return alive
        .filter(m => before.has(m.name)
            ? fraction(m) < STEP_IN_ABOVE
            : m.pos.roomName === targetRoom && fraction(m) < STEP_OUT_BELOW)
        .map(m => m.name)
        .sort()
        .join(',');
}

/**
 * `starve` (docs/CAMPAIGNS.md, "Starve"): its creeps stand on the drain tiles just inside the
 * target room and take the towers' shots. One below STEP_OUT_BELOW steps back across the border
 * and heals until STEP_IN_ABOVE; the others heal it while they're in reach. Healers heal in place
 * so they never walk into the room to do it.
 *
 * From vision of the room, the towers' total energy:
 * - `success` once every tower is under `emptyBelow` (or there are none);
 * - `stalled` once it hasn't reached a new low for `window` ticks (they refill as fast as we drain);
 * - `ignored` after IGNORE_AFTER ticks in the room without a shot;
 * - `failed` when its creeps are gone.
 */
export const starveStep: StepRuntime = {
    advance(node, run, c, ctx) {
        const members = nodeCreeps(ctx.creeps, node);
        if (run.formed && members.length === 0) {
            return { outcome: 'failed', note: 'units lost' };
        }
        if (!run.formed) {
            return {};
        }
        const before = starveState(run.state);
        const alive = members.filter(m => !m.spawning);
        const resting = nextResting(before, alive, c.targetRoom);
        const room = ctx.world.getRoom(c.targetRoom);
        if (!room) {
            return { state: { ...before, resting } };
        }
        return advanceWithVision(node, before, resting, alive, room, c, ctx);
    },

    decide(_node, run, c, creeps, ctx) {
        const members = creeps.filter(m => !m.spawning);
        if (!run.formed) {
            return holdAt(members, meetingPos(c), ctx.world);
        }
        const resting = restingOf(starveState(run.state));
        const posts = drainPosts(c);
        return [...members].sort((a, b) => a.name.localeCompare(b.name)).flatMap((m, i) => {
            const post = posts[i % posts.length];
            const goal = resting.has(m.name) ? restPost(post) : post;
            const intents = healInPlace(m, members);
            if (m.pos.roomName !== goal.roomName || getRange(m.pos, goal) > 0) {
                intents.push({ kind: 'move', creepName: m.name, target: goal, range: 0 });
            }
            return intents;
        });
    },
};

function advanceWithVision(node: PlanNode, before: StarveState, resting: string, alive: readonly MyCreepSnapshot[],
    room: RoomSnapshot, c: Campaign, ctx: RunContext): Advance {
    const tick = ctx.world.tick;
    const emptyBelow = Number(node.params?.emptyBelow ?? DEFAULT_EMPTY_BELOW);
    const window = Number(node.params?.window ?? DEFAULT_WINDOW);
    const towers = towerEnergy(room);
    if (towers.towers === 0) {
        return { outcome: 'success', note: 'no towers' };
    }
    const inRoom = alive.filter(m => m.pos.roomName === c.targetRoom);
    const fired = before.fired
        || (before.last !== undefined && towers.energy < before.last)
        || inRoom.some(m => m.hits < m.hitsMax);
    const lower = before.best === undefined || towers.energy < before.best;
    const state: StarveState = {
        resting,
        exposed: before.exposed + (inRoom.length > 0 ? 1 : 0),
        fired,
        start: before.start ?? towers.energy,
        last: towers.energy,
        best: lower ? towers.energy : before.best,
        bestAt: lower ? tick : before.bestAt,
    };
    const stored = towers.stored > 0 ? `, ${towers.stored} stored` : '';
    if (towers.low(emptyBelow)) {
        return { state, outcome: 'success', note: `towers at ${towers.energy}${stored}` };
    }
    if (!fired && state.exposed >= IGNORE_AFTER) {
        return { state, outcome: 'ignored', note: `${state.exposed} ticks in the room without a shot` };
    }
    if (fired && tick - (state.bestAt ?? tick) >= window) {
        return { state, outcome: 'stalled', note: `towers at ${towers.energy}, lowest ${state.best} ${tick - state.bestAt!} ticks ago${stored}` };
    }
    return { state };
}

/** A step in takes at least this many ticks under fire: onto the room's edge, the drain tile, and back out. */
export const STEP_TICKS = 3;

/**
 * Can one healer of the node's units survive a step in (docs/CAMPAIGNS.md, "Starve")? The armed
 * towers' damage at the best drain tile, from the target record, against a healer's own healing
 * and hits (`body`: its fixed body). A line for `check`, and a problem if it would die within
 * STEP_TICKS. Nothing without a healer (another check warns), or towers to go by.
 */
export function drainSurvival(c: Campaign, node: PlanNode, healerBody: (spec: UnitSpec) => BodyPartConstant[] | null):
    { line?: string; problem?: string } {
    const spec = node.units.map(u => c.units[u]).find((u): u is UnitSpec => (u?.healer ?? 0) > 0);
    const body = spec && healerBody(spec);
    if (!body) {
        return {};
    }
    const armed = (c.target?.towers ?? []).filter(t => t.energy >= TOWER_ENERGY_COST);
    if (!c.target) {
        return { line: `${node.id}: tower damage not known until the target is scouted` };
    }
    const posts = drainPosts(c);
    const damage = Math.min(...posts.map(p => armed.reduce((sum, t) => sum + towerDamageAt(getRange(p, { ...t, roomName: c.targetRoom })), 0)));
    const heal = body.filter(p => p === HEAL).length * HEAL_POWER;
    const hits = body.length * 100;
    const where = `${node.id}: ${armed.length} armed tower${armed.length === 1 ? '' : 's'} do ${Math.round(damage)}/tick at the best drain tile; a healer heals ${heal} and has ${hits} hits`;
    const net = damage - heal;
    if (net <= 0) {
        return { line: `${where}: it outheals them` };
    }
    const lasts = Math.floor(hits / net);
    const line = `${where}: it lasts ~${lasts} ticks`;
    return lasts < STEP_TICKS ? { line, problem: `${node.id}: a healer dies within ${lasts + 1} ticks on the drain tile (${Math.round(damage)} damage a tick, ${heal} healing, ${hits} hits)` } : { line };
}
