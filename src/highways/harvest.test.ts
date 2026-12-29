import { describe, expect, test } from '@jest/globals';
import { PowerBankIntel } from 'intel/types';
import { bodyCost } from 'spawning/body';
import {
    acrossExit, assessHarvest, estimateBreakTicks, exitsHome, HARVEST_MIN_CAPACITY, HarvestInput, HAULER_ENERGY, harvestStations, haulersFor,
    MAX_PAIRS, PAIR_DAMAGE, PAIR_ENERGY, POWER_ATTACKER_BODY, POWER_HAULER_BODY, POWER_HEALER_BODY, walkTicks,
} from './harvest';

const terrainOf = (walls: (x: number, y: number) => boolean, swamp: (x: number, y: number) => boolean = () => false) => ({ isWall: walls, isSwamp: swamp });
const open = terrainOf(() => false);
const at = (roomName: string, x: number, y: number) => ({ x, y, roomName });
const entry = at('W10S14', 0, 20);
const range = (a: { x: number, y: number }, b: { x: number, y: number }) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));

describe('squad bodies', () => {
    test('cost what the plan says, and the healer makes up for what the bank does back', () => {
        const cost = (b: typeof POWER_HEALER_BODY) => bodyCost(b.base!);
        expect(cost(POWER_HEALER_BODY)).toBe(HARVEST_MIN_CAPACITY);
        expect(cost(POWER_HEALER_BODY) + cost(POWER_ATTACKER_BODY)).toBe(PAIR_ENERGY);
        expect(cost(POWER_HAULER_BODY)).toBe(HAULER_ENERGY);
        const heals = POWER_HEALER_BODY.base!.filter(p => p === HEAL).length * HEAL_POWER;
        expect(heals).toBeGreaterThanOrEqual(PAIR_DAMAGE * POWER_BANK_HIT_BACK);
        expect(POWER_ATTACKER_BODY.base![0]).toBe(MOVE);
    });
});

describe('the way home', () => {
    test('comes in where the way out left, in reverse', () => {
        expect(acrossExit(at('W11S14', 49, 20))).toEqual(at('W10S14', 0, 20));
        expect(acrossExit(at('W11S14', 7, 0))).toEqual(at('W11S13', 7, 49));
        expect(acrossExit(at('W0N0', 49, 3))).toEqual(at('E0N0', 0, 3));
        expect(exitsHome([at('W12S14', 49, 5), at('W11S14', 49, 20)])).toEqual([at('W10S14', 0, 20), at('W11S14', 0, 5)]);
    });
});

describe('walkTicks', () => {
    test('counts swamp as 5 and goes round walls', () => {
        const ticks = walkTicks(entry, open, { x: 30, y: 30 });
        expect(ticks.get(20 * 50 + 10)).toBe(10);
        const swamp = walkTicks(entry, terrainOf(() => false, x => x === 5), { x: 30, y: 30 });
        expect(swamp.get(20 * 50 + 10)).toBe(14);
        const wall = walkTicks(entry, terrainOf(x => x === 5), { x: 30, y: 30 });
        expect(wall.has(20 * 50 + 10)).toBe(false);
    });
});

describe('harvestStations', () => {
    const bank = { x: 25, y: 25 };

    test('in the open: three pairs on separate tiles, healers off the tiles next to the bank', () => {
        const stations = harvestStations(bank, entry, open);
        expect(stations).toHaveLength(MAX_PAIRS);
        const tiles = stations.flatMap(s => [s.attacker, s.healer]).map(t => `${t.x}_${t.y}`);
        expect(new Set(tiles).size).toBe(6);
        for (const s of stations) {
            expect(range(s.attacker, bank)).toBe(1);
            expect(range(s.healer, s.attacker)).toBe(1);
            expect(range(s.healer, bank)).toBe(2);
        }
    });

    test('one pair when only one tile next to the bank is open', () => {
        const pocket = terrainOf((x, y) => range({ x, y }, bank) === 1 && !(x === 24 && y === 25));
        expect(harvestStations(bank, entry, pocket).map(s => s.attacker)).toEqual([{ x: 24, y: 25 }]);
    });

    test('nobody stands in the only way to another tile', () => {
        // A bank at the end of a corridor one tile wide: the healer would block its attacker.
        const corridor = terrainOf((x, y) => x >= 15 && y !== 25);
        expect(harvestStations(bank, entry, corridor)).toEqual([]);
        // With one more open tile beside the corridor there's a way round for both.
        const wider = terrainOf((x, y) => x >= 15 && y !== 25 && !(y === 24 && x <= 24));
        const stations = harvestStations(bank, entry, wider);
        expect(stations).toHaveLength(1);
    });

    test('none if the way in does not reach the bank', () => {
        expect(harvestStations(bank, entry, terrainOf(x => x === 15))).toEqual([]);
    });
});

describe('estimateBreakTicks', () => {
    test('more stations and shorter trips are faster', () => {
        const three = estimateBreakTicks(POWER_BANK_HITS, 150, 3);
        expect(three).toBeGreaterThan(POWER_BANK_HITS / (3 * PAIR_DAMAGE));
        expect(three).toBeLessThan(2500);
        expect(estimateBreakTicks(POWER_BANK_HITS, 150, 1)).toBeGreaterThan(POWER_BANK_HITS / PAIR_DAMAGE);
        expect(estimateBreakTicks(POWER_BANK_HITS, 350, 3)).toBeGreaterThan(three);
        expect(estimateBreakTicks(POWER_BANK_HITS, 1500, 3)).toBe(Infinity);
    });
});

describe('assessHarvest', () => {
    const bank: PowerBankIntel = { id: 'b' as Id<Structure>, x: 25, y: 25, power: 3200, hits: POWER_BANK_HITS, decaysAt: 5500, openSpots: 8 };
    const assess = (overrides: Partial<HarvestInput> = {}) => assessHarvest({
        tick: 1000, bank, path: { ticks: 100, exits: [at('W11S14', 49, 20)] }, terrain: open,
        energyCapacity: 12900, storageEnergy: 300000, powerStock: 0, underAttack: false, harvesting: false, ...overrides,
    });

    test('a good bank: the plan, and nothing against it', () => {
        const a = assess();
        expect(a).toMatchObject({ holds: [], pairs: 3, haulers: 3, energy: 3 * PAIR_ENERGY + 3 * HAULER_ENERGY });
        expect(a.blocker).toBeUndefined();
        expect(a.travel).toBeGreaterThan(120);
        expect(haulersFor(10000)).toBe(8);
    });

    test('what makes it impossible', () => {
        expect(assess({ bank: undefined }).blocker).toMatch(/no power bank/);
        expect(assess({ path: undefined }).blocker).toMatch(/no path/);
        expect(assess({ energyCapacity: 5600 }).blocker).toMatch(/energy capacity/);
        expect(assess({ terrain: terrainOf(x => x === 15) }).blocker).toMatch(/no way to stand/);
        expect(assess({ bank: { ...bank, decaysAt: 1500 } }).blocker).toMatch(/disappears in 500/);
    });

    test('what makes it a bad idea', () => {
        const hold = (overrides: Partial<HarvestInput>) => assess(overrides).holds.join();
        expect(hold({ bank: { ...bank, power: 900 } })).toMatch(/only 900 power/);
        expect(hold({ bank: { ...bank, hits: 1900000 } })).toMatch(/already damaged/);
        expect(hold({ hostilesLastSeen: 950 })).toMatch(/50 ticks ago/);
        expect(hold({ hostilesLastSeen: 500 })).toBe('');
        expect(hold({ underAttack: true })).toMatch(/under attack/);
        expect(hold({ storageEnergy: 5000 })).toMatch(/storage has 5000/);
        expect(hold({ powerStock: 12000 })).toMatch(/still to process/);
        expect(hold({ harvesting: true })).toMatch(/already harvesting/);
        const breakTicks = assess().breakTicks;
        expect(hold({ bank: { ...bank, decaysAt: 1000 + breakTicks + 100 } })).toMatch(/tight/);
    });
});
