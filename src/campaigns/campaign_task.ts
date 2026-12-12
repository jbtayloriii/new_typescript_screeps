import { Intent } from "intents/types";
import { hostileSafeModeEnd, SAFE_MODE_SPAWN_LEAD } from "military/safe_mode";
import { FORMING_SQUAD_PRIORITY, MISSION_PRIORITY } from "military/squads";
import { rallyPoint, RALLY_RANGE } from "military/squad_task";
import { getRange } from "snapshot/queries";
import { MyCreepSnapshot } from "snapshot/types";
import { decideRecycle } from "tasks/creep_assignment";
import { SCOUT_BODY } from "tasks/scout_task";
import { CampaignTaskMemory, SpawnRequest, TaskContext, TaskDefinition } from "tasks/types";
import { RUNTIMES } from "./kinds";
import { holdAt } from "./kinds/moves";
import { meetingPos, RunContext } from "./kinds/runtime";
import { scoutIntents, scoutsOf } from "./kinds/scout";
import { needsScout } from "./target";
import { Campaign, NodeRun, PlanNode, SAFE_MODE_NODE } from "./types";
import { missingRoles, nodeCreeps, unitBody, unitCreeps } from "./units";

/**
 * Creeps left from a deployment count towards the next one if they have this long to live when
 * it starts; older ones are recycled while the campaign waits.
 */
export const MIN_REUSE_TTL = 600;

function campaignOf(task: CampaignTaskMemory, ctx: TaskContext): Campaign | undefined {
    return ctx.campaigns[task.campaignId];
}

/** The node whose units spawn and act now: the running one, or the one safe mode interrupted. */
function activeNode(c: Campaign): { node: PlanNode; run: NodeRun; held: boolean } | undefined {
    const d = c.deployment;
    if (!d) {
        return undefined;
    }
    const held = d.running.id === SAFE_MODE_NODE;
    const run = held ? d.interrupted : d.running;
    const node = run && c.plan.nodes.find(n => n.id === run.id);
    return node && run ? { node, run, held } : undefined;
}

/**
 * Runs a campaign the base leads (docs/CAMPAIGNS.md, "How it runs"); `planCampaigns` decides what
 * runs, this turns it into spawns and creep intents.
 *
 * Spawning: while the running node isn't formed, the creeps its units are missing (survivors of
 * earlier nodes and deployments count), at MISSION_PRIORITY.attack until one of them exists, then
 * at FORMING_SQUAD_PRIORITY. The scout step spawns a scout if the target needs one. Nothing spawns
 * while paused, or during a safe mode wait until SAFE_MODE_SPAWN_LEAD ticks of it are left.
 *
 * Creeps: the running node's step decides for its units' creeps; the other units' creeps (and
 * everyone during a safe mode wait or a pause) wait at the meeting point. Between deployments,
 * creeps go home and wait, and those with under MIN_REUSE_TTL to live are recycled.
 */
export const campaignTask: TaskDefinition<CampaignTaskMemory> = {
    getSpawnRequests(task, ctx) {
        const c = campaignOf(task, ctx);
        const active = c && c.status === 'active' && c.deployment && c.deployment.pausedAt === undefined ? activeNode(c) : undefined;
        if (!c || !active || active.run.formed) {
            return [];
        }
        if (active.held) {
            const end = hostileSafeModeEnd(c.targetRoom, ctx.world, ctx.intel);
            if (end !== undefined && end - ctx.world.tick > SAFE_MODE_SPAWN_LEAD) {
                return [];
            }
        }
        const creeps = ctx.creeps.filter(cr => cr.memory.campaign === c.id);
        const requests: SpawnRequest[] = [];
        if (active.node.kind === 'scout' && needsScout(c, ctx.world.tick) && scoutsOf(creeps).length === 0) {
            requests.push({ taskName: task.name, priority: MISSION_PRIORITY.attack, body: SCOUT_BODY, memory: { role: 'scout', campaign: c.id } });
        }
        const forming = nodeCreeps(creeps, active.node).length > 0;
        let n = 0;
        for (const unit of active.node.units) {
            const spec = c.units[unit];
            if (!spec) {
                continue;
            }
            for (const role of missingRoles(spec, unitCreeps(creeps, unit))) {
                // Once one exists, the rest spawn ahead of most of the economy, so it doesn't age waiting.
                const priority = (forming ? FORMING_SQUAD_PRIORITY : MISSION_PRIORITY.attack) - n;
                requests.push({ taskName: task.name, priority, body: unitBody(role, spec.tough), memory: { role, campaign: c.id, unit } });
                n++;
            }
        }
        return requests;
    },

    decide(task, ctx) {
        const c = campaignOf(task, ctx);
        if (!c) {
            return [];
        }
        const creeps = ctx.creeps.filter(cr => !cr.spawning);
        if (c.status !== 'active' || !c.deployment) {
            return betweenDeployments(creeps, ctx);
        }
        const runCtx: RunContext = { world: ctx.world, intel: ctx.intel, creeps: ctx.creeps };
        const meet = meetingPos(c);
        const active = activeNode(c);
        if (!active || active.held || c.deployment.pausedAt !== undefined) {
            return [...holdAt(creeps.filter(cr => cr.memory.role !== 'scout'), meet, ctx.world), ...stayingScouts(c, creeps)];
        }
        const { node, run } = active;
        const runtime = RUNTIMES[node.kind];
        const members = nodeCreeps(creeps, node);
        const scouts = scoutsOf(creeps);
        const intents: Intent[] = runtime
            ? runtime.decide(node, run, c, node.kind === 'scout' ? [...members, ...scouts] : members, runCtx)
            : [];
        const others = creeps.filter(cr => !members.includes(cr) && cr.memory.role !== 'scout');
        intents.push(...holdAt(others, meet, ctx.world));
        if (node.kind !== 'scout') {
            intents.push(...stayingScouts(c, scouts));
        }
        return intents;
    },

    isDone(task, ctx) {
        const c = campaignOf(task, ctx);
        if (!c || c.status === 'done' || c.status === 'cancelled') {
            return true;
        }
        return c.status !== 'active' && ctx.creeps.length === 0;
    },
};

/** Scouts keep their place in the target room if a scout node said `stay`. */
function stayingScouts(c: Campaign, creeps: readonly MyCreepSnapshot[]): Intent[] {
    const stay = c.plan.nodes.some(n => n.kind === 'scout' && n.params?.stay === true);
    return stay ? scoutIntents(c, scoutsOf(creeps)) : [];
}

/** Between deployments: creeps that can still be used wait at home; the rest are recycled. */
function betweenDeployments(creeps: readonly MyCreepSnapshot[], ctx: TaskContext): Intent[] {
    const rally = rallyPoint(ctx.home);
    return creeps.flatMap((creep): Intent[] => {
        if (creep.memory.role === 'scout' || (creep.ticksToLive ?? CREEP_LIFE_TIME) < MIN_REUSE_TTL) {
            return decideRecycle(creep, ctx.home);
        }
        return getRange(creep.pos, rally) > RALLY_RANGE
            ? [{ kind: 'move', creepName: creep.name, target: rally, range: RALLY_RANGE - 1 }]
            : [];
    });
}
