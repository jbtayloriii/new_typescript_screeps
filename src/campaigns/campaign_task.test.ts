import { describe, expect, test } from '@jest/globals';
import { aCampaign, aTargetRecord, campaignMemory, deployedAt } from 'testing/builders/campaign';
import { aTaskContext } from 'testing/builders/context';
import { aRoom } from 'testing/builders/room_snapshot_builder';
import { worldOf } from 'testing/builders/world';
import { FORMING_SQUAD_PRIORITY, MISSION_PRIORITY } from 'military/squads';
import { MyCreepSnapshot, RoomSnapshot } from 'snapshot/types';
import { planTasks } from 'tasks/task_planning';
import { CampaignTaskMemory } from 'tasks/types';
import { campaignTask, MIN_REUSE_TTL } from './campaign_task';
import { Campaign, SAFE_MODE_NODE } from './types';
import { DISMANTLER_BODY, unitBody } from './units';

const TASK: CampaignTaskMemory = { type: 'campaign', name: 'W1N1_campaign_1', roomName: 'W1N1', campaignId: 'c1' };

function context(c: Campaign, opts: { creeps?: MyCreepSnapshot[]; rooms?: RoomSnapshot[]; tick?: number } = {}) {
    const home = aRoom('W1N1').withTick(opts.tick ?? 1000).withRcl(4).withSpawn(10, 10).build();
    const world = worldOf([home, ...(opts.rooms ?? [])]);
    return aTaskContext(home, { world, creeps: opts.creeps ?? world.myCreeps, campaigns: { c1: c } });
}

describe('campaign task: spawning', () => {
    test("the running node's missing creeps, with their unit; the first at the attack priority", () => {
        const c = deployedAt(aCampaign({ units: { main: { melee: 1, healer: 1, tough: true } } }), { id: 'group' });
        expect(campaignTask.getSpawnRequests(TASK, context(c))).toEqual([
            { taskName: TASK.name, priority: MISSION_PRIORITY.attack, body: unitBody('melee', true), memory: { role: 'melee', campaign: 'c1', unit: 'main' } },
            { taskName: TASK.name, priority: MISSION_PRIORITY.attack - 1, body: unitBody('healer', true), memory: { role: 'healer', campaign: 'c1', unit: 'main' } },
        ]);
    });

    test('once one exists, the rest at the forming priority; survivors count', () => {
        const c = deployedAt(aCampaign(), { id: 'group' });
        const ctx = context(c, { rooms: [aRoom('W2N1').withMyCreep('m1', 5, 25, { memory: campaignMemory('melee', 'main') }).build()] });
        expect(campaignTask.getSpawnRequests(TASK, ctx).map(r => [r.memory?.role, r.priority])).toEqual([['healer', FORMING_SQUAD_PRIORITY]]);
    });

    test('nothing once formed, paused, between deployments, or early in a safe mode wait', () => {
        const base = aCampaign();
        expect(campaignTask.getSpawnRequests(TASK, context(deployedAt(base, { id: 'group', formed: true })))).toEqual([]);
        expect(campaignTask.getSpawnRequests(TASK, context(deployedAt(base, { id: 'group' }, 100, { pausedAt: 500 })))).toEqual([]);
        expect(campaignTask.getSpawnRequests(TASK, context(base))).toEqual([]);
        const waiting = deployedAt(base, { id: SAFE_MODE_NODE }, 100, { interrupted: { id: 'group', startedAt: 100 } });
        const safe = (ticks: number) => [aRoom('W3N1').withRcl(5, { my: false, owner: 'them', safeMode: ticks }).build()];
        expect(campaignTask.getSpawnRequests(TASK, context(waiting, { rooms: safe(1000) }))).toEqual([]);
        expect(campaignTask.getSpawnRequests(TASK, context(waiting, { rooms: safe(100) }))).toHaveLength(2);
    });

    test('the scout step: a scout, unless the target was seen lately', () => {
        const c = deployedAt(aCampaign(), { id: 'scout' });
        expect(campaignTask.getSpawnRequests(TASK, context(c)).map(r => r.memory)).toEqual([{ role: 'scout', campaign: 'c1' }]);
        expect(campaignTask.getSpawnRequests(TASK, context({ ...c, target: aTargetRecord(900) }))).toEqual([]);
    });

    test('dismantlers get WORK bodies', () => {
        const c = deployedAt(aCampaign({ units: { main: { dismantler: 1 } } }), { id: 'group' });
        expect(campaignTask.getSpawnRequests(TASK, context(c))[0].body).toEqual(DISMANTLER_BODY);
    });
});

describe('campaign task: creeps', () => {
    test("the running node's creeps follow its step; the others wait at the meeting point", () => {
        const c = deployedAt(aCampaign({ units: { main: { melee: 1 }, extra: { ranged: 1 } } }), { id: 'group' });
        const room = aRoom('W1N1')
            .withMyCreep('m1', 20, 20, { memory: campaignMemory('melee', 'main') })
            .withMyCreep('r1', 21, 20, { memory: campaignMemory('ranged', 'extra') })
            .build();
        const intents = campaignTask.decide(TASK, context(c, { rooms: [room] }));
        expect(intents.map(i => i.kind === 'move' && [i.creepName, i.target.roomName])).toEqual([['m1', 'W2N1'], ['r1', 'W2N1']]);
    });

    test('between deployments: home to wait, or recycled if too old to reuse', () => {
        const room = aRoom('W1N1')
            .withMyCreep('young', 30, 30, { memory: campaignMemory('melee', 'main') })
            .withMyCreep('old', 30, 31, { ticksToLive: MIN_REUSE_TTL - 1, memory: campaignMemory('melee', 'main') })
            .build();
        const intents = campaignTask.decide(TASK, context(aCampaign(), { rooms: [room] }));
        expect(intents).toEqual([
            { kind: 'move', creepName: 'young', target: expect.objectContaining({ x: 10, y: 10 }), range: 3 },
            { kind: 'move', creepName: 'old', target: expect.objectContaining({ x: 10, y: 10 }), range: 1 },
        ]);
    });

    test('done once the campaign ends, or is waiting with no creeps', () => {
        expect(campaignTask.isDone(TASK, context(deployedAt(aCampaign(), { id: 'group' })))).toBe(false);
        expect(campaignTask.isDone(TASK, context(aCampaign()))).toBe(true);
        expect(campaignTask.isDone(TASK, context(aCampaign({ status: 'done' })))).toBe(true);
        const left = [aRoom('W1N1').withMyCreep('m1', 30, 30, { memory: campaignMemory('melee', 'main') }).build()];
        expect(campaignTask.isDone(TASK, context(aCampaign(), { rooms: left }))).toBe(false);
    });
});

describe('planTasks', () => {
    test('a campaign task for each active campaign the base leads', () => {
        const home = aRoom('W1N1').withRcl(4).build();
        const input = { world: worldOf([home]), home, baseMemory: aTaskContext(home).baseMemory, tasks: [], creepsByTask: new Map(), intel: {}, directives: [] };
        const c = deployedAt(aCampaign(), { id: 'scout' });
        expect(planTasks({ ...input, campaigns: [c] }).create).toContainEqual({ type: 'campaign', campaignId: 'c1' });
        expect(planTasks({ ...input, tasks: [TASK], campaigns: [c] }).create).not.toContainEqual({ type: 'campaign', campaignId: 'c1' });
    });
});
