import { describe, expect, test } from '@jest/globals';
import { aCampaign, aTargetRecord, campaignMemory } from 'testing/builders/campaign';
import { aRoom } from 'testing/builders/room_snapshot_builder';
import { worldOf } from 'testing/builders/world';
import {
    allocateSpawns, CampaignBase, previewSpawns, HELPER_SPAWN_SHARE, HELPER_STORAGE_RESERVE, LATE_GRACE, maintainSpawns, MAX_HELPER_TRAVEL, SpawnBaseChoice,
    spawnBases, SpawnNeed, TICKS_PER_ROOM,
} from './spawning';
import { PlanNode } from './types';

const TICK = 1000;
const parts = (n: number): BodyPartConstant[] => Array<BodyPartConstant>(n).fill(MOVE);
const need = (n: number, role: SpawnNeed['role'] = 'melee'): SpawnNeed => ({ unit: 'main', role, body: parts(n) });

function base(roomName: RoomName, overrides: Partial<CampaignBase> = {}): CampaignBase {
    return { roomName, energyCapacity: 100_000, storageEnergy: 100_000, underAttack: false, spawnBusy: [0], ...overrides };
}
const choice = (b: CampaignBase, travel: number, share = 1): SpawnBaseChoice => ({ base: b, travel, share });

describe('allocateSpawns', () => {
    test('one spawn: longest first, back to back', () => {
        const { placed, readyAt } = allocateSpawns([need(10), need(30)], [choice(base('W1N1'), 100)], TICK);
        // 30 parts: 90 ticks from 1000, there at 1190; 10 parts: 30 ticks from 1090, there at 1220.
        expect(placed.map(p => [p.body.length, p.startAt, p.arriveAt])).toEqual([[30, 1000, 1190], [10, 1090, 1220]]);
        expect(readyAt).toBe(1220);
    });

    test('each creep goes where it arrives first; the nearer ones start later to arrive together', () => {
        const lead = choice(base('W1N1'), 100);
        const helper = choice(base('W2N1'), 50, HELPER_SPAWN_SHARE);
        const { placed, readyAt } = allocateSpawns([need(30), need(30)], [lead, helper], TICK);
        // The helper is closer, so it takes the first; its share books its spawn for 180 ticks, so
        // the lead takes the second. Ready at 1190; the helper's creep waits 50 ticks to start.
        expect(readyAt).toBe(1190);
        expect(placed.map(p => [p.base, p.startAt, p.arriveAt])).toEqual([['W1N1', 1000, 1190], ['W2N1', 1050, 1190]]);
    });

    test("busy spawns and refilling energy push starts back; bodies a base can't afford go elsewhere", () => {
        const busy = choice(base('W1N1', { spawnBusy: [40] }), 0);
        expect(allocateSpawns([need(10)], [busy], TICK).placed[0].startAt).toBe(1040);
        // 2 × 500 energy from a 1,000 capacity: the second waits 50 ticks for the refill (ready at
        // 1080, not 1030), and the first then starts late to arrive with it.
        const small = choice(base('W1N1', { energyCapacity: 1000, spawnBusy: [0, 0] }), 0);
        const refilled = allocateSpawns([need(10), need(10)], [small], TICK);
        expect(refilled.readyAt).toBe(1080);
        expect(refilled.placed.map(p => p.arriveAt)).toEqual([1080, 1080]);
        const poor = choice(base('W1N1', { energyCapacity: 400 }), 0);
        const rich = choice(base('W2N1'), 200, HELPER_SPAWN_SHARE);
        expect(allocateSpawns([need(10)], [poor, rich], TICK).placed.map(p => p.base)).toEqual(['W2N1']);
        expect(allocateSpawns([need(10)], [poor], TICK)).toMatchObject({ placed: [], unplaced: [need(10)], readyAt: TICK });
    });
});

describe('spawnBases', () => {
    const meet = 'W3N1';
    const world = worldOf([aRoom('W1N1').withTick(TICK).build()], {
        routes: { 'W9N1>W3N1': ['W8N1', 'W7N1', 'W6N1', 'W5N1', 'W4N1', 'W3N1', 'W3N2'], 'W8N8>W3N1': null },
    });

    test('auto: the lead base, and every helper that is close, safe, stocked and can build a body', () => {
        const bases = [
            base('W1N1', { storageEnergy: 0 }),
            base('W2N1'),
            base('W9N1'),
            base('W8N8'),
            base('W4N1', { underAttack: true }),
            base('W5N1', { storageEnergy: HELPER_STORAGE_RESERVE - 1 }),
            base('W6N1', { energyCapacity: 300 }),
        ];
        const { chosen, leftOut } = spawnBases(aCampaign(), bases, meet, [500, 1300], world, {});
        expect(chosen.map(ch => [ch.base.roomName, ch.travel, ch.share])).toEqual([
            ['W1N1', TICKS_PER_ROOM, 1],
            ['W2N1', TICKS_PER_ROOM, HELPER_SPAWN_SHARE],
        ]);
        expect(leftOut).toEqual([
            { roomName: 'W9N1', reason: `${7 * TICKS_PER_ROOM} ticks from the meeting point (over ${MAX_HELPER_TRAVEL})` },
            { roomName: 'W8N8', reason: 'no route to the meeting point' },
            { roomName: 'W4N1', reason: 'under attack' },
            { roomName: 'W5N1', reason: 'storage 20k under 20k' },
            { roomName: 'W6N1', reason: '300 energy capacity can\'t build any of the bodies (cheapest 500)' },
        ]);
    });

    test('a list: only those, without the distance and storage rules', () => {
        const c = aCampaign({ helpers: ['W9N1', 'W5N1', 'W7N7'] });
        const { chosen, leftOut } = spawnBases(c, [base('W1N1'), base('W2N1'), base('W9N1'), base('W5N1', { storageEnergy: 0 })], meet, [500], world, {});
        expect(chosen.map(ch => ch.base.roomName)).toEqual(['W1N1', 'W9N1', 'W5N1']);
        expect(leftOut).toEqual([{ roomName: 'W7N7', reason: 'not a base' }]);
    });
});

describe('maintainSpawns', () => {
    const node: PlanNode = { id: 'group', kind: 'group', units: ['main'] };
    const c = aCampaign({ units: { main: { melee: 1, healer: 1 } } });
    const input = (tick: number, rooms = [aRoom('W1N1').withTick(tick).build()]) => {
        const world = worldOf(rooms);
        return { world, intel: {}, bases: [base('W1N1', { spawnBusy: [0, 0] })], creeps: world.myCreeps, meetRoom: 'W2N1', bodyEnergy: 1300 };
    };

    test('plans the missing creeps, numbering the slots', () => {
        const { spawns, nextSlot } = maintainSpawns(c, node, undefined, 5, input(TICK));
        expect(spawns.slots.map(s => [s.id, s.role, s.base])).toEqual([['5', 'melee', 'W1N1'], ['6', 'healer', 'W1N1']]);
        expect(spawns.plannedAt).toBe(TICK);
        expect(nextSlot).toBe(7);
    });

    test('drops slots whose creep started, and keeps the plan', () => {
        const first = maintainSpawns(c, node, undefined, 1, input(TICK)).spawns;
        const started = aRoom('W1N1').withTick(TICK + 10)
            .withMyCreep('m1', 10, 10, { spawning: true, memory: { ...campaignMemory('melee', 'main'), slot: '1' } }).build();
        const { spawns, nextSlot } = maintainSpawns(c, node, first, 3, input(TICK + 10, [started]));
        expect(spawns).toEqual({ ...first, slots: first.slots.filter(s => s.id !== '1') });
        expect(nextSlot).toBe(3);
    });

    test('plans again when a slot is late, or the missing creeps changed', () => {
        const first = maintainSpawns(c, node, undefined, 1, input(TICK)).spawns;
        const late = Math.max(...first.slots.map(s => s.startAt)) + LATE_GRACE + 1;
        expect(maintainSpawns(c, node, first, 3, input(late)).spawns.slots.map(s => s.id)).toEqual(['3', '4']);
        // A survivor joined: only the healer is missing now.
        const joined = aRoom('W1N1').withTick(TICK + 1).withMyCreep('old', 10, 10, { memory: campaignMemory('melee', 'main') }).build();
        expect(maintainSpawns(c, node, first, 3, input(TICK + 1, [joined])).spawns.slots.map(s => [s.id, s.role])).toEqual([['3', 'healer']]);
    });
});

describe('previewSpawns', () => {
    test("a starve node: whether one healer survives the drain tile; a lead base that can't build it is a problem", () => {
        const c = aCampaign({
            units: { bait: { healer: 1 } },
            plan: { start: 'drain', nodes: [{ id: 'drain', kind: 'starve', units: ['bait'] }] },
            target: aTargetRecord(TICK, { towers: [{ x: 25, y: 25, energy: 1000 }], drainTiles: [{ x: 1, y: 25 }] }),
        });
        const world = worldOf([aRoom('W1N1').withTick(TICK).build()]);
        const preview = previewSpawns(c, { world, intel: {}, bases: [base('W1N1', { energyCapacity: 1300 })] });
        // 1,300 energy: 4 HEAL + 4 MOVE.
        expect(preview.lines).toContain('drain: 1 armed tower do 150/tick at the best drain tile; a healer heals 48 and has 800 hits: it lasts ~7 ticks');
        expect(preview.problems).toEqual([]);
        expect(previewSpawns(c, { world, intel: {}, bases: [base('W1N1', { energyCapacity: 200 })] }).problems)
            .toEqual(["W1N1's 200 energy capacity can't build a healer body"]);
    });
});
