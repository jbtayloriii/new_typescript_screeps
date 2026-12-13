import { Intent } from "intents/types";
import { chooseStructure, CombatTarget } from "military/combat";
import { RETREAT_BELOW, RETREAT_RECOVER } from "military/squads";
import { COHESION_RANGE, squadHealth } from "military/squad_task";
import { MyCreepSnapshot, Pos, RoomSnapshot } from "snapshot/types";
import { worldRange } from "../room_edges";
import { objectivesFor, objectivesLeft } from "../target";
import { Campaign, NodeRun, PlanNode, UnitRole } from "../types";
import { nodeCreeps, roleOf } from "../units";
import { act, holdAt, nearbyThreat } from "./moves";
import { Advance, meetingPos, RunContext, StepRuntime, targetCenter } from "./runtime";

/** A retreat counts as progress if what's left to break dropped by this share since the last one. */
export const MIN_PROGRESS = 0.05;
/** This many retreats in a row without progress, and the attack gives up (`failed`). */
export const MAX_STALLED_RETREATS = 3;

export interface AttackState {
    readonly mode: 'engage' | 'retreat';
    readonly retreats: number;
    /** Retreats in a row without progress. */
    readonly stalls: number;
    /** Hits left to break (see `hitsLeft`) at the start, then at the last retreat. */
    readonly hits?: number;
}

const INITIAL: AttackState = { mode: 'engage', retreats: 0, stalls: 0 };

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
 * first (ones further off may be behind the walls), then the breach in order, then the objectives, and dismantlers take the structures. Below RETREAT_BELOW total
 * health (with a healer to heal them) they fall back to the meeting point, and go in again at
 * RETREAT_RECOVER.
 *
 * `success` once a visible target has no objectives left. `failed` when its units are all gone,
 * or after MAX_STALLED_RETREATS retreats in a row without breaking MIN_PROGRESS of what's left.
 */
export const attackStep: StepRuntime = {
    advance: (node, run, c, ctx) => advanceAssault(node, run, c, ctx),

    decide(_node, run, c, creeps, ctx) {
        const state = assaultState(run);
        const members = creeps.filter(m => !m.spawning);
        if (!run.formed || state.mode === 'retreat') {
            return holdAt(members, meetingPos(c), ctx.world);
        }
        const leader = chooseLeader(members);
        if (!leader) {
            return [];
        }
        const goal = focus(c);
        const intents: Intent[] = [];
        for (const m of members) {
            const room = ctx.world.getRoom(m.pos.roomName);
            if (m.pos.roomName === c.targetRoom && room) {
                const creep = roleOf(m) === 'dismantler' ? null : nearbyThreat(m, ctx.world);
                const target = creep ?? structureTarget(m.pos, room, c);
                intents.push(...act(m, target, members, ctx.world, m === leader ? goal : leader.pos));
            } else {
                intents.push(...moveOut(m, leader, members, goal, ctx));
            }
        }
        return intents;
    },
};

export function assaultState(run: NodeRun): AttackState {
    return (run.state as unknown as AttackState | undefined) ?? INITIAL;
}

/**
 * The advance `attack` and `dismantle` share: `success` once a visible target has no objectives
 * left; `failed` once the units are gone (or `lost` says why, e.g. no dismantlers left), or after
 * MAX_STALLED_RETREATS retreats without progress; otherwise retreat and engage by health.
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
    const healed = alive.some(m => roleOf(m) === 'healer');
    const health = squadHealth(alive);
    if (state.mode === 'engage' && healed && health < RETREAT_BELOW) {
        const left = hitsLeft(c);
        const stalls = left < hits * (1 - MIN_PROGRESS) ? 0 : state.stalls + 1;
        if (stalls >= MAX_STALLED_RETREATS) {
            return { outcome: 'failed', note: `${stalls} retreats without progress` };
        }
        return { state: { mode: 'retreat', retreats: state.retreats + 1, stalls, hits: left } };
    }
    if (state.mode === 'retreat' && (health >= RETREAT_RECOVER || !healed)) {
        return { state: { ...state, mode: 'engage', hits } };
    }
    return { state: { ...state, hits } };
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
