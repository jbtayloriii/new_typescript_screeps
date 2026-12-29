import { assessHarvest, HarvestAssessment } from "highways/harvest";
import { knownPowerBanks } from "highways/highways";
import { PowerBankIntel } from "intel/types";
import { getMyStructures, powerIn } from "snapshot/queries";
import type { BaseSummary, DirectivePlanInput } from "./planning";
import { DirectiveSpec, isEnded } from "./types";

/** Banks are looked at this often: each look works out where the squad would stand, which takes CPU. */
export const AUTO_HARVEST_INTERVAL = 10;
/**
 * Automatic harvests only trust a bank seen this recently: someone else may have started on an
 * older one. The observer looks at each room about every 100 ticks.
 */
export const AUTO_HARVEST_INTEL_AGE = 200;

/** Whether a base should harvest a bank now, from what the empire planner knows. */
export function assessBank(room: RoomName, bank: PowerBankIntel | undefined, base: BaseSummary, input: DirectivePlanInput): HarvestAssessment {
    const { world, intel, directives } = input;
    const home = world.getRoom(base.roomName);
    return assessHarvest({
        tick: world.tick, bank, path: base.highways?.paths[room], terrain: world.getTerrain(room),
        energyCapacity: base.energyCapacity, storageEnergy: base.storageEnergy, underAttack: base.underAttack,
        powerStock: home ? getMyStructures(home, STRUCTURE_STORAGE).reduce((sum, s) => sum + powerIn(s), 0) : 0,
        harvesting: directives.some(d => d.type === 'powerHarvest' && !isEnded(d) && d.baseRoomName === base.roomName),
        hostilesLastSeen: intel[room]?.hostilesLastSeen,
    });
}

/**
 * New harvests to start: at most one per base and per bank, those with the most power for their
 * energy first. Only for RCL 8 bases with a power spawn and highway scouting on, so cancelling a
 * base's highwayScout directive stops its automatic harvests too. A bank that already had a harvest
 * is never picked again: it was cancelled by hand, or fighters turned up.
 */
export function chooseHarvests(input: DirectivePlanInput): DirectiveSpec[] {
    const { world, intel, directives } = input;
    if (world.tick % AUTO_HARVEST_INTERVAL !== 0) {
        return [];
    }
    const tried = new Set(directives.flatMap(d => d.type === 'powerHarvest' && d.bank ? [d.bank.id] : []));
    const options = input.bases.filter(b => mayHarvest(b, input)).flatMap(base =>
        Object.keys(base.highways?.paths ?? {})
            .filter(room => intel[room] && world.tick - intel[room].lastSeen <= AUTO_HARVEST_INTEL_AGE)
            .flatMap(room => knownPowerBanks(intel, room, world.tick)
                .filter(bank => !tried.has(bank.id))
                .map(bank => ({ base, room, bank, plan: assessBank(room, bank, base, input) }))))
        .filter(o => !o.plan.blocker && o.plan.holds.length === 0)
        .sort((a, b) => b.bank.power / b.plan.energy - a.bank.power / a.plan.energy || a.plan.travel - b.plan.travel);

    const chosen: DirectiveSpec[] = [];
    const busy = new Set<RoomName>();
    for (const { base, room, bank, plan } of options) {
        if (busy.has(base.roomName) || tried.has(bank.id)) {
            continue;
        }
        busy.add(base.roomName);
        tried.add(bank.id);
        chosen.push({
            type: 'powerHarvest', targetRoom: room, source: 'auto', baseRoomName: base.roomName, bank, highway: base.highways!.paths[room],
            reason: `${bank.power} power, ${plan.travel} ticks away`,
        });
    }
    return chosen;
}

/** The cheap checks, before looking at any bank. */
function mayHarvest(base: BaseSummary, { world, directives }: DirectivePlanInput): boolean {
    const home = world.getRoom(base.roomName);
    return base.rcl >= 8 && !base.underAttack && home !== undefined && getMyStructures(home, STRUCTURE_POWER_SPAWN).length > 0
        && directives.some(d => d.type === 'highwayScout' && d.status === 'active' && d.targetRoom === base.roomName)
        && !directives.some(d => d.type === 'powerHarvest' && !isEnded(d) && d.baseRoomName === base.roomName);
}
