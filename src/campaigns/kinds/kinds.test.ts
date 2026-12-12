import { describe, expect, test } from '@jest/globals';
import { aCampaign, aTargetRecord, campaignMemory } from 'testing/builders/campaign';
import { aRoom } from 'testing/builders/room_snapshot_builder';
import { worldOf } from 'testing/builders/world';
import { MyCreepSnapshot, RoomSnapshot } from 'snapshot/types';
import { RALLY_TIMEOUT } from 'military/squad_task';
import { Campaign, NodeRun, PlanNode } from '../types';
import { attackStep, AttackState, MAX_STALLED_RETREATS } from './attack';
import { dismantleStep, dismantleTarget, GUARD_RANGE } from './dismantle';
import { groupStep } from './group';
import { RunContext } from './runtime';
import { scoutStep } from './scout';
import { waitStep } from './wait';

const TICK = 1000;
const ATTACK: PlanNode = { id: 'attack', kind: 'attack', units: ['main'] };
const GROUP: PlanNode = { id: 'group', kind: 'group', units: ['main'] };

function ctx(...rooms: RoomSnapshot[]): RunContext {
    const world = worldOf([aRoom('W1N1').withTick(TICK).build(), ...rooms]);
    return { world, intel: {}, creeps: world.myCreeps };
}

const creepsOf = (c: RunContext): MyCreepSnapshot[] => [...c.creeps];

/** Their room with a rampart in the way at 22,25 (the breach) and a spawn at 25,25. */
function theirRoom() {
    return aRoom('W3N1')
        .withStructure(STRUCTURE_RAMPART, 22, 25, { owner: 'other', hits: 100_000, id: 'ramp' as Id<Structure> })
        .withSpawn(25, 25, { owner: 'other', id: 'spawn1' as Id<Structure> });
}

const withBreach = (): Campaign => aCampaign({
    target: aTargetRecord(TICK, {
        breach: {
            plannedAt: TICK, entrance: 'right', signature: 'x', breakTicks: 80, unreachable: [], paths: [],
            barriers: [{ x: 22, y: 25, hits: 100_000, type: STRUCTURE_RAMPART }],
        },
    }),
});

const formed = (state?: Partial<AttackState>): NodeRun =>
    ({ id: 'attack', startedAt: 900, formed: true, ...(state ? { state: { mode: 'engage', retreats: 0, stalls: 0, ...state } } : {}) });

describe('attack: advance', () => {
    const hurt = (healer = true) => aRoom('W3N1')
        .withMyCreep('m1', 30, 25, { hits: 50, hitsMax: 300, memory: campaignMemory('melee', 'main') })
        .withMyCreep('h1', 31, 25, { hits: 50, hitsMax: 300, memory: campaignMemory(healer ? 'healer' : 'ranged', 'main') })
        .withSpawn(25, 25, { owner: 'other' })
        .build();

    test('waits while forming', () => {
        expect(attackStep.advance(ATTACK, { id: 'attack', startedAt: 900 }, withBreach(), ctx())).toEqual({});
    });

    test('retreats below RETREAT_BELOW, counting a retreat without progress', () => {
        const result = attackStep.advance(ATTACK, formed(), withBreach(), ctx(hurt()));
        expect(result.state).toEqual({ mode: 'retreat', retreats: 1, stalls: 1, hits: 105_000 });
    });

    test('a retreat after real damage is progress', () => {
        const result = attackStep.advance(ATTACK, formed({ hits: 200_000, stalls: 2 }), withBreach(), ctx(hurt()));
        expect(result.state).toMatchObject({ mode: 'retreat', stalls: 0 });
    });

    test(`gives up after ${MAX_STALLED_RETREATS} retreats without progress`, () => {
        const result = attackStep.advance(ATTACK, formed({ hits: 105_000, stalls: MAX_STALLED_RETREATS - 1 }), withBreach(), ctx(hurt()));
        expect(result).toEqual({ outcome: 'failed', note: `${MAX_STALLED_RETREATS} retreats without progress` });
    });

    test('without a healer there is nothing to retreat for', () => {
        expect(attackStep.advance(ATTACK, formed(), withBreach(), ctx(hurt(false))).state).toMatchObject({ mode: 'engage' });
    });

    test('goes back in once healed', () => {
        const healed = aRoom('W2N1')
            .withMyCreep('m1', 5, 25, { memory: campaignMemory('melee', 'main') })
            .withMyCreep('h1', 6, 25, { memory: campaignMemory('healer', 'main') })
            .build();
        expect(attackStep.advance(ATTACK, formed({ mode: 'retreat', retreats: 1 }), withBreach(), ctx(healed)).state)
            .toMatchObject({ mode: 'engage', retreats: 1 });
    });

    test('success once the visible target has no objectives', () => {
        expect(attackStep.advance(ATTACK, formed(), withBreach(), ctx(aRoom('W3N1').build()))).toEqual({ outcome: 'success' });
    });
});

describe('attack: decide', () => {
    test('in the target room: hostile creeps first, then the breach in order (dismantlers only structures)', () => {
        const c = ctx(theirRoom()
            .withMyCreep('m1', 23, 25, { memory: campaignMemory('melee', 'main') })
            .withMyCreep('d1', 23, 24, { memory: campaignMemory('dismantler', 'main') })
            .withHostile(30, 30, { id: 'enemy' as Id<Creep> })
            .build());
        const intents = attackStep.decide(ATTACK, formed(), withBreach(), creepsOf(c), c);
        expect(intents).toContainEqual({ kind: 'move', creepName: 'm1', target: expect.objectContaining({ x: 30, y: 30 }), range: 1 });
        expect(intents).toContainEqual({ kind: 'dismantle', creepName: 'd1', targetId: 'ramp' });
    });

    test('once the breach is down, the objectives', () => {
        const c = ctx(aRoom('W3N1')
            .withSpawn(25, 25, { owner: 'other', id: 'spawn1' as Id<Structure> })
            .withMyCreep('m1', 24, 25, { memory: campaignMemory('melee', 'main') })
            .build());
        expect(attackStep.decide(ATTACK, formed(), withBreach(), creepsOf(c), c))
            .toContainEqual({ kind: 'attack', creepName: 'm1', targetId: 'spawn1' });
    });

    test('on the way: the leader heads for the breach, the others follow it', () => {
        const c = ctx(aRoom('W2N1')
            .withMyCreep('m1', 5, 25, { memory: campaignMemory('melee', 'main') })
            .withMyCreep('h1', 6, 25, { memory: campaignMemory('healer', 'main') })
            .build());
        const intents = attackStep.decide(ATTACK, formed(), withBreach(), creepsOf(c), c);
        expect(intents).toEqual([
            { kind: 'move', creepName: 'm1', target: { x: 22, y: 25, roomName: 'W3N1' }, range: 1 },
        ]);
    });

    test('retreating, or still forming: hold at the meeting point', () => {
        const c = ctx(aRoom('W3N1').withMyCreep('m1', 24, 25, { memory: campaignMemory('melee', 'main') }).build());
        const back = { kind: 'move', creepName: 'm1', target: { x: 5, y: 25, roomName: 'W2N1' }, range: 3 };
        expect(attackStep.decide(ATTACK, formed({ mode: 'retreat' }), withBreach(), creepsOf(c), c)).toEqual([back]);
        expect(attackStep.decide(ATTACK, { id: 'attack', startedAt: 900 }, withBreach(), creepsOf(c), c)).toEqual([back]);
    });
});

describe('dismantle', () => {
    const DISMANTLE: PlanNode = { id: 'dismantle', kind: 'dismantle', units: ['main'] };
    const siege = (c: Campaign = aCampaign()): Campaign => ({ ...c, units: { main: { dismantler: 2, melee: 1, healer: 1 } } });

    test('targets: the breach first; then by tier, fewest effective hits (a rampart counts, and goes first)', () => {
        const room = aRoom('W3N1')
            .withStructure(STRUCTURE_RAMPART, 22, 25, { owner: 'other', hits: 100_000, id: 'ramp' as Id<Structure> })
            .withSpawn(10, 10, { owner: 'other', hits: 5000, id: 'near' as Id<Structure> })
            .withStructure(STRUCTURE_RAMPART, 10, 10, { owner: 'other', hits: 300_000, id: 'cover' as Id<Structure> })
            .withSpawn(40, 40, { owner: 'other', hits: 5000, id: 'far' as Id<Structure> })
            .build();
        const pos = { x: 12, y: 12, roomName: 'W3N1' };
        expect(dismantleTarget(pos, room, withBreach())?.id).toBe('ramp');
        // The near spawn has a 300k rampart on it; the far one is bare.
        expect(dismantleTarget(pos, room, aCampaign())?.id).toBe('far');
        const covered = aRoom('W3N1')
            .withSpawn(10, 10, { owner: 'other', id: 'near' as Id<Structure> })
            .withStructure(STRUCTURE_RAMPART, 10, 10, { owner: 'other', hits: 300_000, id: 'cover' as Id<Structure> })
            .build();
        expect(dismantleTarget(pos, covered, aCampaign())?.id).toBe('cover');
    });

    test('fails once its dismantlers are gone, even with the guard alive', () => {
        const guardOnly = aRoom('W3N1').withSpawn(25, 25, { owner: 'other' })
            .withMyCreep('m1', 30, 25, { memory: campaignMemory('melee', 'main') }).build();
        const run = { id: 'dismantle', startedAt: 900, formed: true };
        expect(dismantleStep.advance(DISMANTLE, run, siege(), ctx(guardOnly))).toEqual({ outcome: 'failed', note: 'dismantlers lost' });
        // Units planned without dismantlers only fail once they're all gone.
        expect(dismantleStep.advance(DISMANTLE, run, aCampaign(), ctx(guardOnly)).outcome).toBeUndefined();
    });

    test('dismantlers share one target; the guard takes creeps near them, else helps; healers follow the lead dismantler', () => {
        const room = (hostileAt: number) => theirRoom()
            .withMyCreep('d1', 23, 25, { memory: campaignMemory('dismantler', 'main') })
            .withMyCreep('d2', 23, 26, { memory: campaignMemory('dismantler', 'main') })
            .withMyCreep('m1', 22, 26, { memory: campaignMemory('melee', 'main') })
            .withMyCreep('h1', 30, 30, { memory: campaignMemory('healer', 'main') })
            .withHostile(23 + hostileAt, 20, { id: 'enemy' as Id<Creep> })
            .build();
        const run = { id: 'dismantle', startedAt: 900, formed: true };
        const near = ctx(room(0));
        const intents = dismantleStep.decide(DISMANTLE, run, siege(withBreach()), creepsOf(near), near);
        expect(intents).toContainEqual({ kind: 'dismantle', creepName: 'd1', targetId: 'ramp' });
        expect(intents).toContainEqual({ kind: 'dismantle', creepName: 'd2', targetId: 'ramp' });
        expect(intents).toContainEqual({ kind: 'move', creepName: 'm1', target: expect.objectContaining({ x: 23, y: 20 }), range: 1 });
        expect(intents).toContainEqual({ kind: 'move', creepName: 'h1', target: expect.objectContaining({ x: 23, y: 25 }), range: 2 });

        const far = ctx(room(GUARD_RANGE + 10));
        expect(dismantleStep.decide(DISMANTLE, run, siege(withBreach()), creepsOf(far), far))
            .toContainEqual({ kind: 'attack', creepName: 'm1', targetId: 'ramp' });
    });
});

describe('group', () => {
    const waited = CREEP_LIFE_TIME - RALLY_TIMEOUT - 1;

    test('with a quorum, part of it goes on once one has waited RALLY_TIMEOUT', () => {
        const c = aCampaign({ units: { main: { melee: 2 } } });
        const one = ctx(aRoom('W2N1').withMyCreep('m1', 5, 25, { ticksToLive: waited, memory: campaignMemory('melee', 'main') }).build());
        expect(groupStep.advance(GROUP, { id: 'group', startedAt: 0 }, c, one)).toEqual({ outcome: 'success', note: `1 of 2 gathered, waited ${RALLY_TIMEOUT} ticks` });
        const everyone = { ...GROUP, params: { quorum: 1 } };
        expect(groupStep.advance(everyone, { id: 'group', startedAt: 0 }, c, one)).toEqual({});
    });

    test('fails without a meeting point', () => {
        const c = aCampaign({ meetingPoint: undefined });
        expect(groupStep.advance(GROUP, { id: 'group', startedAt: 0 }, c, ctx())).toEqual({ outcome: 'failed', note: 'no meeting point' });
    });

    test('creeps go to the meeting point, and fight back on the way', () => {
        const c = ctx(aRoom('W1N1')
            .withMyCreep('m1', 20, 20, { memory: campaignMemory('melee', 'main') })
            .withHostile(21, 21, { id: 'enemy' as Id<Creep> })
            .build());
        expect(groupStep.decide(GROUP, { id: 'group', startedAt: 0 }, aCampaign(), creepsOf(c), c)).toEqual([
            { kind: 'attack', creepName: 'm1', targetId: 'enemy' },
            { kind: 'move', creepName: 'm1', target: { x: 5, y: 25, roomName: 'W2N1' }, range: 3 },
        ]);
    });
});

describe('wait', () => {
    const node = (params: PlanNode['params']): PlanNode => ({ id: 'w', kind: 'wait', units: [], params });

    test('every condition set must hold', () => {
        const run = { id: 'w', startedAt: TICK - 10 };
        expect(waitStep.advance(node({ ticks: 10 }), run, aCampaign(), ctx())).toEqual({ outcome: 'success' });
        expect(waitStep.advance(node({ ticks: 11 }), run, aCampaign(), ctx())).toEqual({});
        expect(waitStep.advance(node({ ticks: 10, untilTick: TICK + 1 }), run, aCampaign(), ctx())).toEqual({});
        const safe = aRoom('W3N1').withRcl(5, { my: false, owner: 'them', safeMode: 100 }).build();
        expect(waitStep.advance(node({ untilSafeModeEnds: true }), run, aCampaign(), ctx(safe))).toEqual({});
        expect(waitStep.advance(node({ untilSafeModeEnds: true }), run, aCampaign(), ctx())).toEqual({ outcome: 'success' });
    });
});

describe('scout', () => {
    const node: PlanNode = { id: 'scout', kind: 'scout', units: [] };

    test('fails with no route; otherwise waits for a fresh target record', () => {
        const noRoute = aCampaign({ approach: { plannedAt: 1, from: 'W1N1', route: [] } });
        expect(scoutStep.advance(node, { id: 'scout', startedAt: 0 }, noRoute, ctx())).toEqual({ outcome: 'failed', note: 'no route from W1N1' });
        expect(scoutStep.advance(node, { id: 'scout', startedAt: 0 }, aCampaign(), ctx())).toEqual({});
    });

    test('its scouts go to the target room', () => {
        const c = ctx(aRoom('W1N1').withMyCreep('s1', 10, 10, { memory: campaignMemory('scout', undefined) }).build());
        expect(scoutStep.decide(node, { id: 'scout', startedAt: 0 }, aCampaign(), creepsOf(c), c))
            .toEqual([{ kind: 'move', creepName: 's1', target: { x: 25, y: 25, roomName: 'W3N1' }, range: 20 }]);
    });
});
