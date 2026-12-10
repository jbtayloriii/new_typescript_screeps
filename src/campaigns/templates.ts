import { RoomIntel } from "intel/types";
import { armedTowers, AttackProfile, attackProfile } from "military/attack_profile";
import { CampaignPlan, TemplateName, UnitSpec } from "./types";

/**
 * Starting plans for new campaigns (docs/CAMPAIGNS.md, "Templates"). Each is a straight line;
 * the default edges send failures to `ready` and handle safe mode.
 */

export const TEMPLATE_NAMES: readonly TemplateName[] = ['assault', 'siege', 'drain'];

export function isTemplateName(name: string): name is TemplateName {
    return (TEMPLATE_NAMES as readonly string[]).includes(name);
}

const PLANS: { readonly [T in TemplateName]: CampaignPlan } = {
    assault: {
        start: 'scout',
        nodes: [
            { id: 'scout', kind: 'scout', units: [] },
            { id: 'group', kind: 'group', units: ['main'] },
            { id: 'attack', kind: 'attack', units: ['main'] },
        ],
    },
    siege: {
        start: 'scout',
        nodes: [
            { id: 'scout', kind: 'scout', units: [] },
            { id: 'group', kind: 'group', units: ['main'] },
            { id: 'dismantle', kind: 'dismantle', units: ['main'] },
        ],
    },
    drain: {
        start: 'scout',
        nodes: [
            { id: 'scout', kind: 'scout', units: [] },
            // A drain that stalls, is ignored or fails still leaves the attack to do.
            { id: 'drain', kind: 'starve', units: ['bait'], next: { stalled: 'group', ignored: 'group', failed: 'group' } },
            { id: 'group', kind: 'group', units: ['main', 'bait'] },
            { id: 'attack', kind: 'attack', units: ['main', 'bait'] },
        ],
    },
};

/** Most healers a main unit gets for the towers. */
const MAX_TOWER_HEALERS = 3;

/**
 * The main unit for a target, from its scouting profile:
 * - undefended: dismantlers and a melee guard for creeps that spawn;
 * - static: dismantlers, a guard, and a healer per tower that can fire (up to 3);
 * - defended or unknown: today's attack squad of 4 (2 melee, 1 ranged, 1 healer). A siege swaps
 *   a melee for 2 dismantlers.
 * Rough until the "can we win?" check sizes units to the towers and defenders.
 */
export function mainUnit(template: TemplateName, profile: AttackProfile, intel: RoomIntel | undefined): UnitSpec {
    switch (profile) {
        case 'undefended':
            return { dismantler: 3, melee: 1 };
        case 'static': {
            const towers = intel ? armedTowers(intel) : 1;
            return { dismantler: 2, melee: 1, healer: Math.max(1, Math.min(MAX_TOWER_HEALERS, towers)) };
        }
        default:
            return template === 'siege' ? { dismantler: 2, melee: 1, ranged: 1, healer: 1 } : { melee: 2, ranged: 1, healer: 1 };
    }
}

/** A template's plan and units for a target, sized from what intel says about it. */
export function fromTemplate(template: TemplateName, intel: RoomIntel | undefined, tick: number)
    : { plan: CampaignPlan; units: { [name: string]: UnitSpec }; profile: AttackProfile } {
    const profile = attackProfile(intel, tick);
    const units: { [name: string]: UnitSpec } = { main: mainUnit(template, profile, intel) };
    if (template === 'drain') {
        units.bait = { healer: 2 };
    }
    // A copy: the plan is saved in Memory and edited there.
    return { plan: JSON.parse(JSON.stringify(PLANS[template])) as CampaignPlan, units, profile };
}
