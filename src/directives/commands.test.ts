import { describe, expect, test } from '@jest/globals';
import { createCommands, formatAttackIntel, formatDirective } from './commands';
import { createTestMemory } from 'testing/memory';
import { worldOf } from 'testing/builders/world';
import { aRoom } from 'testing/builders/room_snapshot_builder';

function setup() {
    const memory = createTestMemory();
    memory.bases_v3['W1N1'] = { currentControllerLevelPlan: 0, lastBaseLayoutPlanTick: 0, initialSpawn: '10_10', baseLayout: {} };
    let tick = 100;
    return { memory, cmd: createCommands(() => memory, () => tick), setTick: (t: number) => { tick = t; } };
}

describe('console commands', () => {
    test('create manual directives, pending without a base', () => {
        const { memory, cmd } = setup();
        expect(cmd.remoteMine('W1N2')).toBe('Created d0 remoteMine W1N2 [pending] (manual)');
        expect(cmd.scout('W5N5', { base: 'W1N1' })).toBe('Created d1 scout W5N5 [active] from W1N1 (manual)');
        expect(cmd.claim('W2N3', { x: 20, y: 25 })).toContain('d2 claim W2N3');
        expect(memory.directives.d2.spawnPos).toEqual({ x: 20, y: 25 });
        expect(memory.directives.d0.createdAt).toBe(100);
    });

    test('rejects bad input and duplicates', () => {
        const { cmd } = setup();
        expect(cmd.remoteMine('nowhere')).toBe('Invalid room name: nowhere');
        expect(cmd.scout('W5N5', { base: 'W9N9' })).toBe('Not a base: W9N9');
        expect(cmd.claim('W2N3', { x: 0, y: 25 })).toContain('within 1-48');
        cmd.scout('W5N5');
        expect(cmd.scout('W5N5')).toContain('Already exists: d0');
    });

    test('loot needs intel for the room', () => {
        const { memory, cmd } = setup();
        expect(cmd.loot('W2N1')).toBe("No intel for W2N1: run cmd.scout('W2N1') first.");
        memory.intel = { W2N1: { lastSeen: 50, sources: [], keeperLairs: 0, hostileCombatCreeps: 0, loot: 3000 } };
        expect(cmd.loot('W2N1', { base: 'W1N1' })).toBe('Created d0 loot W2N1 [active] from W1N1 (manual)');
        expect(cmd.loot('nowhere')).toBe('Invalid room name: nowhere');
    });

    test('list and cancel', () => {
        const { cmd, setTick } = setup();
        expect(cmd.list()).toBe('No directives.');
        cmd.remoteMine('W1N2');
        setTick(200);
        expect(cmd.cancel('d0')).toBe('Cancelled d0 remoteMine W1N2 [cancelled] (manual) - cancelled from the console');
        expect(cmd.cancel('d0')).toContain('Already cancelled');
        expect(cmd.cancel('d9')).toBe('No directive d9');
        expect(cmd.list()).toBe('No directives.');
        expect(cmd.list(true)).toContain('d0 remoteMine W1N2 [cancelled]');
        expect(cmd.help()).toContain('cmd.claim');
    });
});

describe('military commands', () => {
    test('attack and defend with a size', () => {
        const { memory, cmd } = setup();
        expect(cmd.attack('W3N3', { size: 6 })).toBe('Created d0 attack W3N3 [pending] (manual) size 6');
        expect(cmd.defend('W1N2', { base: 'W1N1' })).toBe('Created d1 defend W1N2 [active] from W1N1 (manual)');
        expect(cmd.attack('W3N3', { size: 0 })).toContain('Size must be');
        expect(memory.directives.d0.size).toBe(6);
    });

    test('escort guards another directive, in its room', () => {
        const { memory, cmd } = setup();
        cmd.claim('W2N3');
        expect(cmd.escort('d0')).toBe('Created d1 escort W2N3 [pending] (manual) escorting d0');
        expect(memory.directives.d1.escortedId).toBe('d0');
        expect(cmd.escort('d0')).toContain('Already exists');
        expect(cmd.escort('d9')).toBe('No directive d9');
        expect(cmd.escort('d1')).toContain("Can't escort");
    });
});


describe('cmd.layout', () => {
    test('prints the layout by RCL with warnings, and turns the overlay on', () => {
        const { memory, cmd } = setup();
        memory.bases_v3['W1N1'] = {
            ...memory.bases_v3['W1N1'],
            layoutVersion: 2,
            layoutWarnings: ['only 13 grid slots fit; dropped extensions (RCL 8)'],
            baseLayout: { 1: ['10_10_s'], 2: ['12_12_x', '13_12_x'], 3: ['14_14_t'] },
        };
        const out = cmd.layout('W1N1');
        expect(out).toContain('W1N1 layout v2:');
        expect(out).toContain('RCL 2: extension 2');
        expect(out).toContain('RCL 4: -');
        expect(out).toContain('only 13 grid slots fit');
        expect(memory.visuals['W1N1']).toEqual({ panels: ['layout'], until: 300 });
    });

    test('shows built/planned counts when the room is visible', () => {
        const memory = createTestMemory();
        memory.bases_v3['W1N1'] = { currentControllerLevelPlan: 0, lastBaseLayoutPlanTick: 0, initialSpawn: '10_10', baseLayout: { 2: ['12_12_x', '13_12_x'] } };
        const cmd = createCommands(() => memory, () => 100, () => new Set(['12_12_extension']));
        expect(cmd.layout('W1N1')).toContain('RCL 2: extension 1/2');
    });

    test('keeps HUD panels that are on, and turns only the overlay off', () => {
        const { memory, cmd } = setup();
        memory.visuals = { W1N1: { panels: ['tasks'], until: 150 } };
        cmd.layout('W1N1');
        expect(memory.visuals['W1N1'].panels).toEqual(['tasks', 'layout']);
        expect(cmd.layout('W1N1', 'off')).toBe('Layout overlay off in W1N1.');
        expect(memory.visuals['W1N1']).toEqual({ panels: ['tasks'], until: 300 });
        memory.visuals = { W1N1: { panels: ['layout'], until: 150 } };
        cmd.layout('W1N1', 'off');
        expect(memory.visuals['W1N1']).toBeUndefined();
    });

    test('rejects rooms that are not bases', () => {
        const { cmd } = setup();
        expect(cmd.layout('W9N9')).toBe('Not a base: W9N9');
    });
});

describe('cmd.claim and cmd.evaluate', () => {
    test('force is saved on the claim', () => {
        const { memory, cmd } = setup();
        cmd.claim('W2N3', { force: true });
        expect(memory.directives.d0.force).toBe(true);
    });

    test('evaluate needs intel, then prints the spawn tile, checks and readiness', () => {
        const memory = createTestMemory();
        memory.bases_v3['W1N1'] = { currentControllerLevelPlan: 0, lastBaseLayoutPlanTick: 0, initialSpawn: '10_10', baseLayout: {} };
        const bases = [{ roomName: 'W1N1', energyCapacity: 550, staticMining: true, rcl: 2, storageEnergy: 0, underAttack: false }];
        const planInput = () => ({ world: worldOf([aRoom('W1N1').withTick(100).build()]), directives: [], bases, intel: memory.intel });
        const cmd = createCommands(() => memory, () => 100, undefined, planInput);
        expect(cmd.evaluate('W2N3')).toBe("No intel for W2N3: run cmd.scout('W2N3') first (or cmd.claim, which scouts it).");

        memory.intel['W2N3'] = {
            lastSeen: 90, sources: [{ id: 's' as Id<Source>, x: 10, y: 10 }, { id: 't' as Id<Source>, x: 40, y: 40 }],
            controller: { x: 25, y: 25, level: 0 }, keeperLairs: 0, hostileCombatCreeps: 0,
        };
        const out = cmd.evaluate('W2N3');
        expect(out).toMatch(/^W2N3 from W1N1:\n  spawn \d+,\d+ · sources \d+, \d+ · controller \d+ \(walking\)/);
        expect(out).toContain('extension stamps 12/12 · route 1 room: W2N3');
        expect(out).toContain('room: ok · base: not ready (base RCL 2 < 4)');
    });
});

describe('formatDirective for claims', () => {
    test('shows the phase, spawn tile and how far the spawn is built', () => {
        const d = {
            id: 'd7', type: 'claim' as const, targetRoom: 'W2N3', source: 'manual' as const, status: 'active' as const, createdAt: 1,
            baseRoomName: 'W1N1', phase: 'building' as const, spawnPos: { x: 24, y: 9 }, spawnProgress: 6300,
        };
        expect(formatDirective(d)).toBe('d7 claim W2N3 [active] from W1N1 (manual) building spawn 24,9 42%');
    });

    test('journal: the last events, optionally for one room', () => {
        const { cmd } = setup();
        expect(cmd.journal()).toBe('No journal events.');
        cmd.attack('W2N1', { base: 'W1N1' });
        cmd.claim('W3N1');
        expect(cmd.journal()).toBe('100 directiveCreated W2N1 d0 from W1N1 - attack (manual)\n100 directiveCreated W3N1 d1 - claim (manual)');
        expect(cmd.journal(1)).toBe('100 directiveCreated W3N1 d1 - claim (manual)');
        expect(cmd.journal(20, 'W2N1')).toBe('100 directiveCreated W2N1 d0 from W1N1 - attack (manual)');
    });
});

describe('attack intel in cmd.list', () => {
    const base = { lastSeen: 900, sources: [], keeperLairs: 0, hostileCombatCreeps: 0 };

    test('another player\'s room: profile, intel age and defenses', () => {
        const intel = {
            ...base,
            defense: {
                towers: [{ x: 1, y: 1, energy: 800 }, { x: 2, y: 2, energy: 0 }],
                spawns: 1,
                ramparts: { count: 12, minKeyHits: 300000 },
                threat: { attack: 0, ranged: 0, work: 0, heal: 0 },
                storedEnergy: 125000,
            },
        };
        expect(formatAttackIntel(intel, 1000)).toBe('target: static, intel 100 ticks old · towers 1/2 armed (800 energy) · spawns 1'
            + ' · ramparts 12, weakest over a spawn/tower 300k · creep parts 0 attack, 0 ranged, 0 work, 0 heal · stored 125k');
    });

    test('a room nobody owns, and no intel', () => {
        expect(formatAttackIntel({ ...base, hostileCombatCreeps: 2, hostileStructures: 3 }, 1000))
            .toBe('target: defended, intel 100 ticks old · combat creeps 2 · towers 0 · structures 3');
        expect(formatAttackIntel(undefined, 1000)).toBe('target: unknown, no intel');
    });

    test('shown under active attacks only', () => {
        const { cmd } = setup();
        cmd.attack('W2N1', { size: 2 });
        cmd.remoteMine('W1N2');
        expect(cmd.list().split('\n')).toEqual([
            expect.stringContaining('attack W2N1'),
            '    target: unknown, no intel',
            expect.stringContaining('remoteMine W1N2'),
        ]);
    });
});

describe('highway commands', () => {
    test('highwayScout needs a base, and highways lists rooms and banks', () => {
        const { memory, cmd } = setup();
        expect(cmd.highwayScout('W5N5')).toBe('Not a base: W5N5');
        expect(cmd.highways('W5N5')).toBe('Not a base: W5N5');
        expect(cmd.highways()).toContain('W1N1: not scouting highways');
        expect(cmd.highwayScout('W1N1')).toBe('Created d0 highwayScout W1N1 [active] from W1N1 (manual)');

        memory.bases_v3['W1N1'].highways = { plannedAt: 1, queue: ['W1N0'], paths: { W0N2: { ticks: 120, exits: [] }, W0N1: { ticks: 60, exits: [] } } };
        memory.intel = { W0N1: { lastSeen: 80, sources: [], keeperLairs: 0, hostileCombatCreeps: 0, powerBanks: [
            { id: 'b' as Id<Structure>, x: 20, y: 21, power: 3200, hits: 2000000, decaysAt: 4100, openSpots: 3 },
        ] } };
        expect(cmd.highways()).toBe([
            'W1N1: 2 highway rooms in reach, 1 still to search',
            '  W0N1 · 60 ticks away · seen 20 ago · bank at 20,21: 3200 power, 2M hits, 4000 ticks left, 3 open tiles',
            '  W0N2 · 120 ticks away · not seen yet',
        ].join('\n'));
    });
});

describe('cmd.powerHarvest', () => {
    function harvestSetup(storageEnergy = 300000) {
        const memory = createTestMemory();
        memory.bases_v3['W11S14'] = { currentControllerLevelPlan: 8, lastBaseLayoutPlanTick: 0, initialSpawn: '10_10', baseLayout: {},
            highways: { plannedAt: 1, queue: [], paths: { W10S14: { ticks: 60, exits: [{ x: 49, y: 20, roomName: 'W11S14' }] } } } };
        memory.intel = { W10S14: { lastSeen: 90, sources: [], keeperLairs: 0, hostileCombatCreeps: 0, powerBanks: [
            { id: 'b' as Id<Structure>, x: 25, y: 25, power: 3200, hits: 2000000, decaysAt: 4900, openSpots: 8 },
        ] } };
        const cmd = createCommands(() => memory, () => 100, undefined, () => ({
            world: worldOf([aRoom('W11S14').withTick(100).withRcl(8).build()]), directives: Object.values(memory.directives), intel: memory.intel,
            bases: [{ roomName: 'W11S14', energyCapacity: 12900, staticMining: true, rcl: 8, storageEnergy, underAttack: false, highways: memory.bases_v3['W11S14'].highways }],
        }));
        return { memory, cmd };
    }

    test('check only shows the plan; without it the harvest starts, once', () => {
        const { memory, cmd } = harvestSetup();
        const check = cmd.powerHarvest('W10S14', { check: true });
        expect(check).toContain('bank 3200 power');
        expect(check).toContain('3 pairs + 3 haulers');
        expect(check).toMatch(/ok$/);
        expect(memory.directives).toEqual({});

        expect(cmd.powerHarvest('W10S14')).toContain('Created d0 powerHarvest W10S14 [active] from W11S14');
        expect(memory.directives.d0).toMatchObject({ bank: { power: 3200 }, highway: { ticks: 60 } });
        expect(cmd.powerHarvest('W10S14')).toContain('Already exists');
        expect(cmd.list()).toContain('breaking, 3200 power, 100% hits left');
    });

    test('holds back when it is a bad idea, unless forced, and refuses the impossible', () => {
        const { memory, cmd } = harvestSetup(5000);
        expect(cmd.powerHarvest('W10S14')).toContain('not now (force skips): storage has 5000');
        expect(memory.directives).toEqual({});
        expect(cmd.powerHarvest('W10S14', { force: true })).toContain('Created');
        expect(cmd.powerHarvest('W10S15', { force: true })).toContain("can't harvest: no power bank");
        expect(cmd.powerHarvest('W10S14', { base: 'W1N1' })).toBe('Not a base: W1N1');
    });
});
