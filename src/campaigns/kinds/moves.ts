import { Intent } from "intents/types";
import { chooseTarget, CombatTarget, decideCombat } from "military/combat";
import { getRange } from "snapshot/queries";
import { MyCreepSnapshot, Pos } from "snapshot/types";
import { WorldSnapshot } from "snapshot/world";
import { roleOf } from "../units";

/** Creeps count as at the meeting point (or any point they hold) within this range. */
export const MEET_RANGE = 3;
/** Campaign creeps fight back against hostile creeps this close, wherever they are. */
export const SELF_DEFENSE_RANGE = 3;

/**
 * A hostile creep within SELF_DEFENSE_RANGE to fight back against (healers first, as in
 * `chooseTarget`), or null. Only creeps this close: one further away may be behind walls, and
 * chasing it sends the creep round through the next room.
 */
export function nearbyThreat(creep: MyCreepSnapshot, world: WorldSnapshot): CombatTarget | null {
    const room = world.getRoom(creep.pos.roomName);
    const near = room?.hostileCreeps.filter(h => getRange(creep.pos, h.pos) <= SELF_DEFENSE_RANGE) ?? [];
    return room && near.length > 0 ? chooseTarget(creep.pos, { ...room, hostileCreeps: near }, 'none') : null;
}

/**
 * One creep acting on a target (or none) this tick: fighters fight it (see `decideCombat`),
 * dismantlers take structures apart, healers heal the group. Without a target, it moves to
 * `follow` (within `followRange`), if given.
 */
export function act(creep: MyCreepSnapshot, target: CombatTarget | null, group: readonly MyCreepSnapshot[],
    world: WorldSnapshot, follow: Pos | null, followRange = 1): Intent[] {
    const role = roleOf(creep);
    const room = world.getRoom(creep.pos.roomName);
    let intents: Intent[] = [];
    if (role === 'dismantler') {
        if (target?.kind === 'structure') {
            intents.push(getRange(creep.pos, target.pos) <= 1
                ? { kind: 'dismantle', creepName: creep.name, targetId: target.id as Id<Structure> }
                : { kind: 'move', creepName: creep.name, target: target.pos, range: 1 });
        }
    } else if (room && (target || role === 'healer')) {
        intents = decideCombat(creep, role ?? 'melee', target, room, group, null);
    }
    const moving = intents.some(i => i.kind === 'move');
    if (!moving && follow && getRange(creep.pos, follow) > followRange) {
        intents.push({ kind: 'move', creepName: creep.name, target: follow, range: followRange });
    }
    return intents;
}

/**
 * Creeps holding a point (gathering, waiting, retreating to heal): each goes to within
 * MEET_RANGE of it, fighting back against hostiles nearby, and healers heal whoever is hurt.
 */
export function holdAt(creeps: readonly MyCreepSnapshot[], pos: Pos, world: WorldSnapshot): Intent[] {
    return creeps.filter(c => !c.spawning).flatMap(creep =>
        act(creep, roleOf(creep) === 'dismantler' ? null : nearbyThreat(creep, world), creeps, world, pos, MEET_RANGE));
}
