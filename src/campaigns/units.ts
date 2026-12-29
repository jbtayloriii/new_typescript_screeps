import { SQUAD_BODIES } from "military/squads";
import { MyCreepSnapshot } from "snapshot/types";
import { bodyCost, buildBody, MILITARY_PART_ORDER, orderParts } from "spawning/body";
import { BodyPattern } from "tasks/types";
import { Campaign, PlanNode, UNIT_ROLES, UnitRole, UnitSpec } from "./types";

/** WORK and MOVE: 25 WORK takes BREACH_POWER hits a tick off a structure. */
export const DISMANTLER_BODY: BodyPattern = { pattern: [WORK, MOVE], maxRepeats: 25, order: MILITARY_PART_ORDER };

/** The body a role's creeps get without TOUGH, ordered for combat. */
export function unitBody(role: UnitRole): BodyPattern {
    return role === 'dismantler' ? DISMANTLER_BODY : SQUAD_BODIES[role];
}

/**
 * Working parts per TOUGH part in `tough` bodies (ATTACKS.md Phase 2): melee and dismantlers are
 * in front, where they're shot first; ranged creeps and healers stand back.
 */
export const WORK_PER_TOUGH: Record<UnitRole, number> = { melee: 3, dismantler: 3, ranged: 4, healer: 4 };

/**
 * A role's body built for `energy`, or null if not even one working part fits. With `tough`:
 * as many working parts as fit (up to the role's usual cap), one TOUGH per WORK_PER_TOUGH of
 * them (rounded up), and one MOVE per other part so it keeps full speed on plains. Ordered for
 * combat either way: TOUGH, working parts, MOVE, HEAL (MILITARY_PART_ORDER).
 */
export function unitParts(role: UnitRole, tough: boolean | undefined, energy: number): BodyPartConstant[] | null {
    const body = unitBody(role);
    if (!tough) {
        return buildBody(body, energy);
    }
    const work = body.pattern.find(p => p !== MOVE) ?? MOVE;
    for (let n = body.maxRepeats; n >= 1; n--) {
        const toughParts = Math.ceil(n / WORK_PER_TOUGH[role]);
        const move = n + toughParts;
        const parts = [...Array<BodyPartConstant>(toughParts).fill(TOUGH), ...Array<BodyPartConstant>(n).fill(work),
            ...Array<BodyPartConstant>(move).fill(MOVE)];
        if (parts.length <= MAX_CREEP_SIZE && bodyCost(parts) <= energy) {
            return orderParts(parts, MILITARY_PART_ORDER);
        }
    }
    return null;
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
