import { describe, expect, test } from '@jest/globals';
import { aRoom, RoomSnapshotBuilder } from 'testing/builders/room_snapshot_builder';
import { worldOf } from 'testing/builders/world';
import { RoomSnapshot } from 'snapshot/types';
import { HAULING_TIMEOUT, planHarvestPhase } from './power_harvest_phases';
import { Directive } from './types';

const BANK = 'bank' as Id<Structure>;
const home = aRoom('W11S14').withTick(1000).withRcl(8);
const directive = (overrides: Partial<Directive> = {}): Directive => ({
    id: 'd1', type: 'powerHarvest', targetRoom: 'W10S14', source: 'manual', status: 'active', createdAt: 900, baseRoomName: 'W11S14',
    bank: { id: BANK, x: 25, y: 25, power: 3000, hits: 2000000, decaysAt: 5000, openSpots: 8 },
    highway: { ticks: 60, exits: [{ x: 49, y: 20, roomName: 'W11S14' }] }, stations: [{ attacker: { x: 24, y: 25 }, healer: { x: 23, y: 25 }, ticks: 25 }],
    ...overrides,
});
const highway = () => aRoom('W10S14').withTick(1000);
const withBank = (hits = 2000000) => highway().withStructure(STRUCTURE_POWER_BANK, 25, 25, { id: BANK, owner: 'other', hits });
const plan = (d: Directive, room?: RoomSnapshotBuilder, homeRoom: RoomSnapshot = home.build()) =>
    planHarvestPhase(d, worldOf([homeRoom, ...(room ? [room.build()] : [])]));
const carrier = aRoom('W11S14').withTick(1000).withRcl(8).withMyCreep('h', 5, 5, {
    memory: { taskName: 't', baseRoomName: 'W11S14', role: 'powerHauler' }, resources: { [RESOURCE_POWER]: 500 },
}).build();

describe('planHarvestPhase: breaking', () => {
    test('works out the stations once, and cancels without any', () => {
        expect(plan(directive({ stations: undefined })).patch.stations).toHaveLength(3);
        expect(plan(directive()).patch).toEqual({});
        const wall = new Set(Array.from({ length: 50 }, (_, y) => `10_${y}`));
        expect(planHarvestPhase(directive({ stations: undefined }), worldOf([home.build()], { walls: { W10S14: wall } })).end)
            .toMatchObject({ status: 'cancelled' });
    });

    test("keeps the bank's hits up to date", () => {
        expect(plan(directive(), withBank(1500000)).patch.bank).toMatchObject({ hits: 1500000, power: 3000 });
    });

    test('goes on to hauling once the bank is seen broken', () => {
        const ruin = highway().withRuin(25, 25, 0, { resources: { [RESOURCE_POWER]: 3000 } });
        const result = plan(directive(), ruin);
        expect(result.patch).toEqual({ harvestPhase: 'hauling', brokenAt: 1000, loosePower: 3000 });
        expect(result.alert).toContain('3000 power');
    });

    test('cancels when the bank is gone, or past its time without vision', () => {
        expect(plan(directive(), highway()).end).toEqual({ status: 'cancelled', reason: 'the bank is gone' });
        expect(plan(directive({ bank: { ...directive().bank!, decaysAt: 1000 } })).end?.reason).toBe('the bank disappeared');
    });

    test('cancels for fighters near the bank, not ones passing far away or unarmed ones', () => {
        expect(plan(directive(), withBank().withHostile(30, 30, { owner: 'them' })).end?.reason).toBe('fighters near the bank');
        expect(plan(directive(), withBank().withHostile(45, 45, { owner: 'them' })).end).toBeUndefined();
        expect(plan(directive(), withBank().withHostile(30, 30, { owner: 'them', activeParts: { [MOVE]: 1 } })).end).toBeUndefined();
    });
});

describe('planHarvestPhase: hauling', () => {
    const hauling = (overrides: Partial<Directive> = {}) => directive({ harvestPhase: 'hauling', brokenAt: 950, loosePower: 3000, ...overrides });

    test('goes on while there is power there, as last seen', () => {
        expect(plan(hauling(), highway().withDrop(25, 25, 1200, RESOURCE_POWER))).toEqual({ patch: { loosePower: 1200 } });
        expect(plan(hauling())).toEqual({ patch: {} });
    });

    test('is done once it is all home, but not while a hauler still carries some', () => {
        expect(plan(hauling(), highway()).end?.status).toBe('done');
        expect(plan(hauling(), highway(), carrier).end).toBeUndefined();
    });

    test('counts the power put in storage, not what died with its hauler', () => {
        const d = hauling({ loads: { h: 1250, dead: 1000 }, powerHome: 1250 });
        expect(plan(d, highway(), carrier).patch).toMatchObject({ loads: { h: 500 }, powerHome: 2000 });
        const empty = aRoom('W11S14').withTick(1000).withRcl(8).withMyCreep('h', 5, 5, { memory: { taskName: 't', baseRoomName: 'W11S14', role: 'powerHauler' } }).build();
        const result = plan(d, highway(), empty);
        expect(result.patch).toMatchObject({ loads: {}, powerHome: 2500 });
        expect(result.end).toEqual({ status: 'done', reason: '2500 of 3000 power brought home' });
    });

    test('fighters or the timeout end it, but never with power on the way', () => {
        const contested = highway().withDrop(25, 25, 1200, RESOURCE_POWER).withHostile(26, 26, { owner: 'them' });
        expect(plan(hauling(), contested).end?.status).toBe('cancelled');
        expect(plan(hauling(), contested, carrier).end).toBeUndefined();
        const late = hauling({ brokenAt: 1000 - HAULING_TIMEOUT - 1 });
        expect(plan(late).end?.reason).toContain('gave up');
        expect(plan(late, undefined, carrier).end).toBeUndefined();
    });
});
