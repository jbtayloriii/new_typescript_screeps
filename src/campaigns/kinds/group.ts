import { RALLY_TIMEOUT } from "military/squad_task";
import { getRange } from "snapshot/queries";
import { meetingPointOf } from "../target";
import { UNIT_ROLES } from "../types";
import { isNodeComplete, nodeCreeps } from "../units";
import { holdAt, MEET_RANGE } from "./moves";
import { meetingPos, StepRuntime } from "./runtime";

/**
 * The share of a group's creeps that may go on without the rest, once one of them has waited
 * RALLY_TIMEOUT (as squads do), unless the node sets `quorum`. 1 waits for everyone.
 */
export const DEFAULT_QUORUM = 0.5;

/**
 * `group`: the node's units spawn and gather at the meeting point. `success` once they're all
 * there; or, once one of them has waited RALLY_TIMEOUT since spawning, with `quorum` of them
 * (default half), rather than waiting while their lives run out. `failed` if there's no meeting
 * point (no route to the target).
 */
export const groupStep: StepRuntime = {
    advance(node, _run, c, ctx) {
        if (!meetingPointOf(c)) {
            return { outcome: 'failed', note: 'no meeting point' };
        }
        const meet = meetingPos(c);
        const members = nodeCreeps(ctx.creeps, node).filter(m => !m.spawning);
        const gathered = members.filter(m => getRange(m.pos, meet) <= MEET_RANGE);
        if (members.length > 0 && gathered.length === members.length && isNodeComplete(c, node, ctx.creeps)) {
            return { outcome: 'success', note: `${gathered.length} gathered` };
        }
        const wanted = node.units.reduce((sum, unit) =>
            sum + UNIT_ROLES.reduce((n, role) => n + (c.units[unit]?.[role] ?? 0), 0), 0);
        const quorum = typeof node.params?.quorum === 'number' ? node.params.quorum : DEFAULT_QUORUM;
        const waited = gathered.some(m => m.ticksToLive !== undefined && m.ticksToLive < CREEP_LIFE_TIME - RALLY_TIMEOUT);
        if (waited && quorum < 1 && gathered.length >= Math.max(1, Math.ceil(quorum * wanted))) {
            return { outcome: 'success', note: `${gathered.length} of ${wanted} gathered, waited ${RALLY_TIMEOUT} ticks` };
        }
        return {};
    },

    decide(_node, _run, c, creeps, ctx) {
        return holdAt(creeps, meetingPos(c), ctx.world);
    },
};
