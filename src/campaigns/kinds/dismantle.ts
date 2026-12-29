import { chooseTarget, CombatTarget, STRUCTURE_TIERS } from "military/combat";
import { getRange } from "snapshot/queries";
import { MyCreepSnapshot, Pos, RoomSnapshot, StructureSnapshot } from "snapshot/types";
import { objectivesFor } from "../target";
import { Campaign, UnitRole } from "../types";
import { roleOf } from "../units";
import { advanceAssault, assaultState, focus, moveOut, pullback } from "./attack";
import { act, holdAt } from "./moves";
import { meetingPos, StepRuntime } from "./runtime";

/** Guards take hostile creeps this close to a dismantler; farther ones are left alone. */
export const GUARD_RANGE = 5;
/** Guards and healers stay this close to the lead dismantler. */
export const ESCORT_RANGE = 2;

/** Leaders: dismantlers first, so the guard and healers keep up with them. */
const LEAD_ORDER: readonly (UnitRole | undefined)[] = ['dismantler', 'melee', 'ranged', 'healer', undefined];

export function chooseDismantleLeader(members: readonly MyCreepSnapshot[]): MyCreepSnapshot | undefined {
    return [...members].sort((a, b) =>
        LEAD_ORDER.indexOf(roleOf(a)) - LEAD_ORDER.indexOf(roleOf(b)) || a.name.localeCompare(b.name))[0];
}

/** Their rampart on the structure's tile, which takes the damage first. */
function coverOf(s: StructureSnapshot, room: RoomSnapshot): StructureSnapshot | undefined {
    return s.structureType === STRUCTURE_RAMPART ? undefined : room.structures.find(r => r.structureType === STRUCTURE_RAMPART
        && r.owner === 'other' && r.pos.x === s.pos.x && r.pos.y === s.pos.y);
}

/** A structure's hits plus its rampart's: what it takes to get rid of it. */
export function effectiveHits(s: StructureSnapshot, room: RoomSnapshot): number {
    return s.hits + (coverOf(s, room)?.hits ?? 0);
}

/**
 * The structure dismantlers break next, in a visible target room: the first barrier of the
 * breach still standing, else the goal's objectives by tier (towers, spawns, extensions, the
 * rest), and within a tier the fewest effective hits first, then the closest (ATTACKS.md Phase 3).
 * An objective under a rampart means the rampart first.
 */
export function dismantleTarget(pos: Pos, room: RoomSnapshot, c: Campaign): CombatTarget | null {
    for (const b of c.target?.breach?.barriers ?? []) {
        const s = room.structures.find(s => s.pos.x === b.x && s.pos.y === b.y && s.structureType === b.type);
        if (s) {
            return { id: s.id, pos: s.pos, kind: 'structure' };
        }
    }
    const objectives = objectivesFor(c.goal, room);
    const tiered = new Set(STRUCTURE_TIERS.flat());
    const groups = [...STRUCTURE_TIERS.map(tier => objectives.filter(s => tier.includes(s.structureType))),
        objectives.filter(s => !tiered.has(s.structureType))];
    for (const group of groups) {
        const best = [...group].sort((a, b) =>
            effectiveHits(a, room) - effectiveHits(b, room) || getRange(pos, a.pos) - getRange(pos, b.pos) || a.id.localeCompare(b.id))[0];
        if (best) {
            const s = coverOf(best, room) ?? best;
            return { id: s.id, pos: s.pos, kind: 'structure' };
        }
    }
    return null;
}

/** A hostile creep within GUARD_RANGE of a dismantler, for the guard to take, or null. */
function threatToDismantlers(guard: MyCreepSnapshot, room: RoomSnapshot, dismantlers: readonly MyCreepSnapshot[]): CombatTarget | null {
    const near = room.hostileCreeps.filter(h => dismantlers.some(d => d.pos.roomName === room.name && getRange(d.pos, h.pos) <= GUARD_RANGE));
    return near.length > 0 ? chooseTarget(guard.pos, { ...room, hostileCreeps: near }, 'none') : null;
}

/**
 * `dismantle`: dismantlers work through the breach, then the objectives by effective hits. The
 * guard (melee and ranged) stays by them and takes hostile creeps that come within GUARD_RANGE
 * of a dismantler, otherwise helps on the same structure; healers follow the lead dismantler and
 * heal. They move out together, pull hurt members back and retreat to heal like `attack`.
 *
 * `success` once a visible target has no objectives left. `failed` when its dismantlers are all
 * gone (if its units have any), its units are gone, after MAX_STALLED_RETREATS retreats
 * without progress, or when they're too old to go back in after a retreat.
 */
export const dismantleStep: StepRuntime = {
    advance(node, run, c, ctx) {
        const planned = node.units.some(u => (c.units[u]?.dismantler ?? 0) > 0);
        return advanceAssault(node, run, c, ctx, members =>
            planned && !members.some(m => roleOf(m) === 'dismantler') ? 'dismantlers lost' : undefined);
    },

    decide(_node, run, c, creeps, ctx) {
        const members = creeps.filter(m => !m.spawning);
        const state = assaultState(run);
        if (!run.formed || state.mode === 'retreat') {
            return holdAt(members, meetingPos(c), ctx.world);
        }
        const { fighting, intents } = pullback(members, state, c);
        const leader = chooseDismantleLeader(fighting);
        if (!leader) {
            return intents;
        }
        const goal = focus(c);
        const dismantlers = fighting.filter(m => roleOf(m) === 'dismantler');
        const leaderRoom = leader.pos.roomName === c.targetRoom ? ctx.world.getRoom(c.targetRoom) : undefined;
        // Everyone on the same structure, chosen from where the leader is.
        const shared = leaderRoom ? dismantleTarget(leader.pos, leaderRoom, c) : null;
        for (const m of fighting) {
            const room = ctx.world.getRoom(m.pos.roomName);
            if (m.pos.roomName !== c.targetRoom || !room) {
                intents.push(...moveOut(m, leader, fighting, goal, ctx));
                continue;
            }
            const structure = shared ?? dismantleTarget(m.pos, room, c);
            const follow = m === leader ? goal : leader.pos;
            switch (roleOf(m)) {
                case 'dismantler':
                    intents.push(...act(m, structure, members, ctx.world, follow));
                    break;
                case 'healer':
                    intents.push(...act(m, null, members, ctx.world, follow, ESCORT_RANGE));
                    break;
                default:
                    intents.push(...act(m, threatToDismantlers(m, room, dismantlers) ?? structure, members, ctx.world, follow, ESCORT_RANGE));
            }
        }
        return intents;
    },
};
