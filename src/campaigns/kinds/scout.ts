import { Intent } from "intents/types";
import { getRange } from "snapshot/queries";
import { MyCreepSnapshot } from "snapshot/types";
import { needsScout } from "../target";
import { Campaign } from "../types";
import { StepRuntime, targetCenter } from "./runtime";

/** Scouts sit within this range of the target room's middle. */
const SCOUT_RANGE = 20;

/** The campaign's scouts: `[MOVE]` creeps with role scout. */
export function scoutsOf(creeps: readonly MyCreepSnapshot[]): MyCreepSnapshot[] {
    return creeps.filter(c => c.memory.role === 'scout');
}

/** Scouts go to the target room and stay there: their vision keeps the target record fresh. */
export function scoutIntents(c: Campaign, scouts: readonly MyCreepSnapshot[]): Intent[] {
    const center = targetCenter(c);
    return scouts
        .filter(s => !s.spawning && getRange(s.pos, center) > SCOUT_RANGE)
        .map((s): Intent => ({ kind: 'move', creepName: s.name, target: center, range: SCOUT_RANGE }));
}

/**
 * `scout`: ends `success` as soon as the target record is fresh (seen within TARGET_MAX_AGE), at
 * once if it already is. Otherwise the campaign task spawns a scout, which goes to the target
 * room; the record refreshes once the room is visible. `failed` if there's no route to it.
 * With `stay`, scouts keep their place in the target room for the rest of the deployment.
 */
export const scoutStep: StepRuntime = {
    advance(_node, _run, c, ctx) {
        if (!needsScout(c, ctx.world.tick)) {
            return { outcome: 'success', note: c.target ? `seen ${ctx.world.tick - c.target.seenAt} ticks ago` : undefined };
        }
        if (c.approach && c.approach.from === c.leadBase && c.approach.route.length === 0) {
            return { outcome: 'failed', note: `no route from ${c.leadBase}` };
        }
        return {};
    },

    decide(_node, _run, c, creeps) {
        return scoutIntents(c, scoutsOf(creeps));
    },
};
