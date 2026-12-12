import { hostileSafeModeEnd } from "military/safe_mode";
import { holdAt } from "./moves";
import { meetingPos, StepRuntime } from "./runtime";

/**
 * `wait`: its units (if any) wait at the meeting point. `success` once every condition set holds:
 * `ticks` since the node started, `untilTick`, `untilSafeModeEnds` (the target's). With none set,
 * at once.
 */
export const waitStep: StepRuntime = {
    advance(node, run, c, ctx) {
        const tick = ctx.world.tick;
        const p = node.params ?? {};
        const waiting: string[] = [];
        if (typeof p.ticks === 'number' && tick - run.startedAt < p.ticks) {
            waiting.push('ticks');
        }
        if (typeof p.untilTick === 'number' && tick < p.untilTick) {
            waiting.push('untilTick');
        }
        if (p.untilSafeModeEnds === true && hostileSafeModeEnd(c.targetRoom, ctx.world, ctx.intel) !== undefined) {
            waiting.push('untilSafeModeEnds');
        }
        return waiting.length === 0 ? { outcome: 'success' } : {};
    },

    decide(_node, _run, c, creeps, ctx) {
        return holdAt(creeps, meetingPos(c), ctx.world);
    },
};
