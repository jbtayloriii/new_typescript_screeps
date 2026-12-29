import { describe, expect, test } from '@jest/globals';
import { PowerBankIntel, RoomIntel } from 'intel/types';
import { aRoom } from 'testing/builders/room_snapshot_builder';
import { worldOf } from 'testing/builders/world';
import { BaseSummary, DirectivePlanInput, planDirectives } from './planning';
import { AUTO_HARVEST_INTEL_AGE, chooseHarvests } from './power_harvest_selection';
import { Directive } from './types';

const TICK = 1000;
const bank = (id: string, overrides: Partial<PowerBankIntel> = {}): PowerBankIntel =>
    ({ id: id as Id<Structure>, x: 25, y: 25, power: 3000, hits: POWER_BANK_HITS, decaysAt: TICK + 4500, openSpots: 8, ...overrides });
const seen = (banks: PowerBankIntel[], overrides: Partial<RoomIntel> = {}): RoomIntel =>
    ({ lastSeen: TICK, sources: [], keeperLairs: 0, hostileCombatCreeps: 0, powerBanks: banks, ...overrides });
const base = (roomName: string, reach: { [room: string]: number }, overrides: Partial<BaseSummary> = {}): BaseSummary => ({
    roomName, energyCapacity: 12900, staticMining: false, rcl: 8, storageEnergy: 300000, underAttack: false,
    highways: { plannedAt: 1, queue: [], paths: Object.fromEntries(Object.entries(reach).map(([room, ticks]) =>
        [room, { ticks, exits: [{ x: 49, y: 20, roomName }] }])) },
    ...overrides,
});
const home = (name: string) => aRoom(name).withTick(TICK).withRcl(8).withStructure(STRUCTURE_POWER_SPAWN, 20, 20).build();
const scouting = (room: string, overrides: Partial<Directive> = {}): Directive => ({
    id: `scout_${room}`, type: 'highwayScout', targetRoom: room, baseRoomName: room, source: 'auto', status: 'active', createdAt: 1, ...overrides });
const harvest = (overrides: Partial<Directive> = {}): Directive => ({
    id: 'h', type: 'powerHarvest', targetRoom: 'W10S14', baseRoomName: 'W11S14', source: 'auto', status: 'active', createdAt: 1, bank: bank('b1'), ...overrides });

function input(overrides: Partial<DirectivePlanInput> = {}): DirectivePlanInput {
    return {
        world: worldOf([home('W11S14')]), bases: [base('W11S14', { W10S14: 60 })], directives: [scouting('W11S14')],
        intel: { W10S14: seen([bank('b1')]) }, ...overrides,
    };
}
const picks = (overrides: Partial<DirectivePlanInput> = {}) => chooseHarvests(input(overrides)).map(d => `${d.baseRoomName} ${d.bank!.id}`);

describe('chooseHarvests', () => {
    test('starts on a good bank, with its bank, path and reason saved', () => {
        expect(chooseHarvests(input())).toEqual([{
            type: 'powerHarvest', targetRoom: 'W10S14', source: 'auto', baseRoomName: 'W11S14', bank: bank('b1'),
            highway: { ticks: 60, exits: [{ x: 49, y: 20, roomName: 'W11S14' }] }, reason: expect.stringMatching(/^3000 power, \d+ ticks away$/),
        }]);
    });

    test('only for RCL 8 bases with a power spawn and scouting on', () => {
        expect(picks({ bases: [base('W11S14', { W10S14: 60 }, { rcl: 7 })] })).toEqual([]);
        expect(picks({ world: worldOf([aRoom('W11S14').withTick(TICK).withRcl(8).build()]) })).toEqual([]);
        expect(picks({ directives: [] })).toEqual([]);
        expect(picks({ directives: [scouting('W11S14', { status: 'cancelled' })] })).toEqual([]);
    });

    test('not while anything speaks against it', () => {
        expect(picks({ bases: [base('W11S14', { W10S14: 60 }, { storageEnergy: 20000 })] })).toEqual([]);
        expect(picks({ bases: [base('W11S14', { W10S14: 60 }, { underAttack: true })] })).toEqual([]);
        expect(picks({ intel: { W10S14: seen([bank('b1', { power: 900 })]) } })).toEqual([]);
        expect(picks({ intel: { W10S14: seen([bank('b1', { decaysAt: TICK + 1000 })]) } })).toEqual([]);
        expect(picks({ intel: { W10S14: seen([bank('b1')], { hostilesLastSeen: TICK - 50 }) } })).toEqual([]);
        expect(picks({ intel: { W10S14: seen([bank('b1')], { lastSeen: TICK - AUTO_HARVEST_INTEL_AGE - 1 }) } })).toEqual([]);
        expect(picks({ intel: {} })).toEqual([]);
    });

    test('one harvest at a time, and never the same bank twice', () => {
        const other = { W10S14: seen([bank('b1'), bank('b2', { x: 35 })]) };
        expect(picks({ intel: other, directives: [scouting('W11S14'), harvest()] })).toEqual([]);
        expect(picks({ directives: [scouting('W11S14'), harvest({ status: 'cancelled' })] })).toEqual([]);
        expect(picks({ intel: other, directives: [scouting('W11S14'), harvest({ status: 'cancelled' })] })).toEqual(['W11S14 b2']);
    });

    test('prefers the most power for the energy, and gives each base its own bank', () => {
        const intel = { W10S14: seen([bank('small', { power: 1600 })]), W10S15: seen([bank('big', { power: 5000 })]) };
        expect(picks({ intel, bases: [base('W11S14', { W10S14: 60, W10S15: 80 })] })).toEqual(['W11S14 big']);
        const two = {
            world: worldOf([home('W11S14'), home('W11S16')]), directives: [scouting('W11S14'), scouting('W11S16')],
            bases: [base('W11S14', { W10S14: 60, W10S15: 80 }), base('W11S16', { W10S15: 50 })],
        };
        expect(picks({ intel, ...two })).toEqual(['W11S16 big', 'W11S14 small']);
        // One bank for both: the closer base takes it.
        expect(picks({ intel: { W10S15: intel.W10S15 }, ...two })).toEqual(['W11S16 big']);
    });

    test('looks only every few ticks', () => {
        expect(picks({ world: worldOf([{ ...home('W11S14'), tick: TICK + 1 }]) })).toEqual([]);
    });

    test('planDirectives creates it, with an alert', () => {
        const changes = planDirectives(input());
        expect(changes.create.filter(c => c.type === 'powerHarvest')).toHaveLength(1);
        expect(changes.alerts).toEqual([expect.stringMatching(/^\[W10S14\] power harvest from W11S14: 3000 power/)]);
    });
});
