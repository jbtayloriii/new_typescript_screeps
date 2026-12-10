import { RoomIntel } from "intel/types";
import { AttackPhase } from "directives/types";

/**
 * What an attack target looks like from intel (docs/ATTACKS.md, Phase 1). Later phases build the
 * squad from it.
 * - undefended: no towers with energy, no hostile fighters;
 * - static: towers with energy, no hostile fighters;
 * - defended: hostile fighters (attack or ranged attack parts);
 * - unknown: no intel, or older than ATTACK_INTEL_MAX_AGE.
 */
export type AttackProfile = 'undefended' | 'static' | 'defended' | 'unknown';

/** An attack only plans from intel at most this old; older, it scouts the target first. */
export const ATTACK_INTEL_MAX_AGE = 1500;

/** Start of an attack's reason while it scouts (for `cmd.list`). */
export const ATTACK_SCOUTING_REASON = 'scouting the target';

export function isAttackIntelFresh(intel: RoomIntel | undefined, tick: number): intel is RoomIntel {
    return intel !== undefined && tick - intel.lastSeen <= ATTACK_INTEL_MAX_AGE;
}

/** Fighters: from the remembered threat in another player's room, else the combat creeps seen. */
function hasFighters(intel: RoomIntel): boolean {
    const threat = intel.defense?.threat;
    return threat ? threat.attack + threat.ranged > 0 : intel.hostileCombatCreeps > 0;
}

/** Towers that can fire: from the defense intel if there is some, else the tower count. */
export function armedTowers(intel: RoomIntel): number {
    return intel.defense
        ? intel.defense.towers.filter(t => t.energy >= TOWER_ENERGY_COST).length
        : intel.hostileTowers ?? 0;
}

export function attackProfile(intel: RoomIntel | undefined, tick: number): AttackProfile {
    if (!isAttackIntelFresh(intel, tick)) {
        return 'unknown';
    }
    if (hasFighters(intel)) {
        return 'defended';
    }
    return armedTowers(intel) > 0 ? 'static' : 'undefended';
}

/** An attack's phase: scouting until the target's intel is fresh enough to plan from. */
export function attackPhase(intel: RoomIntel | undefined, tick: number): AttackPhase {
    return isAttackIntelFresh(intel, tick) ? 'ready' : 'scouting';
}
