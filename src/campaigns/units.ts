import { SQUAD_BODIES } from "military/squads";
import { MyCreepSnapshot } from "snapshot/types";
import { BodyPattern } from "tasks/types";
import { Campaign, PlanNode, UNIT_ROLES, UnitRole, UnitSpec } from "./types";

/** WORK and MOVE: 25 WORK takes BREACH_POWER hits a tick off a structure. */
export const DISMANTLER_BODY: BodyPattern = { pattern: [WORK, MOVE], maxRepeats: 25 };

/** TOUGH parts first, with the MOVE to carry them: they soak the first hits (`tough: true` units). */
const TOUGH_BASE: readonly BodyPartConstant[] = [TOUGH, TOUGH, TOUGH, MOVE, MOVE, MOVE];

/** The body a role's creeps get. With `tough`, TOUGH comes first and the pattern repeats less. */
export function unitBody(role: UnitRole, tough = false): BodyPattern {
    const body = role === 'dismantler' ? DISMANTLER_BODY : SQUAD_BODIES[role];
    if (!tough) {
        return body;
    }
    const room = Math.floor((MAX_CREEP_SIZE - TOUGH_BASE.length) / body.pattern.length);
    return { base: TOUGH_BASE, pattern: body.pattern, maxRepeats: Math.min(body.maxRepeats, room) };
}

/** The campaign's creeps (spawning included), wherever they are. */
export function campaignCreeps(creeps: readonly MyCreepSnapshot[], campaignId: string): MyCreepSnapshot[] {
    return creeps.filter(c => c.memory.campaign === campaignId);
}

/** A unit's creeps among the campaign's. */
export function unitCreeps(creeps: readonly MyCreepSnapshot[], unit: string): MyCreepSnapshot[] {
    return creeps.filter(c => c.memory.unit === unit);
}

/** The creeps of the node's units, spawning included. */
export function nodeCreeps(creeps: readonly MyCreepSnapshot[], node: PlanNode): MyCreepSnapshot[] {
    return creeps.filter(c => c.memory.unit !== undefined && node.units.includes(c.memory.unit));
}

export function roleOf(creep: MyCreepSnapshot): UnitRole | undefined {
    const role = creep.memory.role;
    return role === 'melee' || role === 'ranged' || role === 'healer' || role === 'dismantler' ? role : undefined;
}

/** Roles the unit still needs, one entry per missing creep, in UNIT_ROLES order. */
export function missingRoles(spec: UnitSpec, creeps: readonly MyCreepSnapshot[]): UnitRole[] {
    const missing: UnitRole[] = [];
    for (const role of UNIT_ROLES) {
        const have = creeps.filter(c => roleOf(c) === role).length;
        for (let i = have; i < (spec[role] ?? 0); i++) {
            missing.push(role);
        }
    }
    return missing;
}

/** True once every role of every unit of the node has all its creeps, spawned. */
export function isNodeComplete(c: Campaign, node: PlanNode, creeps: readonly MyCreepSnapshot[]): boolean {
    return node.units.every(unit => {
        const spec = c.units[unit];
        const spawned = unitCreeps(creeps, unit).filter(cr => !cr.spawning);
        return spec !== undefined && missingRoles(spec, spawned).length === 0;
    });
}

/** "melee 2/2 healer 0/1" */
export function formatStrength(spec: UnitSpec, creeps: readonly MyCreepSnapshot[]): string {
    return UNIT_ROLES.filter(role => (spec[role] ?? 0) > 0)
        .map(role => `${role} ${creeps.filter(c => roleOf(c) === role && !c.spawning).length}/${spec[role]}`)
        .join(' ');
}
