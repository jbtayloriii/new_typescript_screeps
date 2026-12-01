import { describe, expect, test } from '@jest/globals';
import { LOOT_THREAT_COOLDOWN, lootDanger, lootLeft, LOOTER_PRIORITY, lootTask, MAX_LOOTERS } from './loot_task';
import { aRoom, energy } from 'testing/builders/room_snapshot_builder';
import { aTaskContext } from 'testing/builders/context';
import { worldOf } from 'testing/builders/world';
import { RoomIntel } from 'intel/types';
import { Directive } from 'directives/types';
import { MyCreepSnapshot, RoomSnapshot } from 'snapshot/types';
import { LootTaskMemory } from './types';
import { WorkerState } from './behaviors';

const task: LootTaskMemory = { name: 'loot', roomName: 'W1N1', type: 'loot', targetRoom: 'W2N1', directiveId: 'd1' };
const directive: Directive = { id: 'd1', type: 'loot', targetRoom: 'W2N1', source: 'manual', status: 'active', createdAt: 500, baseRoomName: 'W1N1' };
const intel = (overrides: Partial<RoomIntel> = {}): RoomIntel =>
    ({ lastSeen: 600, sources: [], keeperLairs: 0, hostileCombatCreeps: 0, loot: 5000, ...overrides });
const looter = (state: WorkerState, extra: Partial<MyCreepSnapshot> = {}): Partial<MyCreepSnapshot> =>
    ({ memory: { taskName: 'loot', baseRoomName: 'W1N1', state }, activeParts: { [CARRY]: 8, [MOVE]: 8 }, store: energy(0, 400), ...extra });

function ctx(opts: { target?: RoomSnapshot, creeps?: readonly MyCreepSnapshot[], intel?: RoomIntel | null } = {}) {
    // 800 capacity → 8 CARRY per looter → 400 a trip.
    const home = aRoom('W1N1').withTick(1000).withEnergy(800, 800).withSpawn(10, 10, { energy: 0 }).build();
    const rooms = opts.target ? [home, opts.target] : [home];
    return aTaskContext(home, {
        world: worldOf(rooms), creeps: opts.creeps ?? [],
        intel: opts.intel === null ? {} : { W2N1: opts.intel ?? intel() },
        directives: { d1: directive },
    });
}

describe('lootDanger', () => {
    test('live: combat creeps or towers with energy; else safe', () => {
        expect(lootDanger(task, ctx({ target: aRoom('W2N1').withHostile(5, 5).build() }))).toBe('hostiles');
        expect(lootDanger(task, ctx({ target: aRoom('W2N1').withTower(5, 5, { owner: 'other', energy: 500 }).build() }))).toBe('towers');
        expect(lootDanger(task, ctx({ target: aRoom('W2N1').withTower(5, 5, { owner: 'other', energy: 0 }).build() }))).toBeNull();
        // Live and clear wins over intel's recent hostiles.
        expect(lootDanger(task, ctx({ target: aRoom('W2N1').build(), intel: intel({ hostilesLastSeen: 999 }) }))).toBeNull();
    });

    test('without vision: intel towers, hostiles, recent hostiles, safe mode, or no intel', () => {
        expect(lootDanger(task, ctx())).toBeNull();
        expect(lootDanger(task, ctx({ intel: intel({ hostileTowers: 1 }) }))).toBe('towers');
        expect(lootDanger(task, ctx({ intel: intel({ hostilesLastSeen: 1000 - LOOT_THREAT_COOLDOWN + 1 }) }))).toBe('hostiles');
        expect(lootDanger(task, ctx({ intel: intel({ hostilesLastSeen: 1000 - LOOT_THREAT_COOLDOWN }) }))).toBeNull();
        expect(lootDanger(task, ctx({ intel: intel({ controller: { x: 1, y: 1, level: 3, owner: 'them', safeModeEnd: 2000 } }) }))).toBe('safe mode');
        expect(lootDanger(task, ctx({ intel: null }))).toBe('no intel');
    });
});

describe('lootTask.getSpawnRequests', () => {
    test('sizes looters to the loot, up to MAX_LOOTERS', () => {
        expect(lootTask.getSpawnRequests(task, ctx({ intel: intel({ loot: 700 }) }))).toHaveLength(2);
        expect(lootTask.getSpawnRequests(task, ctx())).toHaveLength(MAX_LOOTERS);
        expect(lootTask.getSpawnRequests(task, ctx())[0]).toMatchObject({ taskName: 'loot', priority: LOOTER_PRIORITY });
    });

    test('counts looters already out, and spawns none while dangerous', () => {
        const out = aRoom('W1N1').withMyCreep('l', 20, 20, looter(WorkerState.GATHERING)).build().creepsPresent;
        expect(lootTask.getSpawnRequests(task, ctx({ creeps: out }))).toHaveLength(MAX_LOOTERS - 1);
        expect(lootTask.getSpawnRequests(task, ctx({ intel: intel({ hostileTowers: 2 }) }))).toEqual([]);
    });

    test('sends one to look when the room hasn\'t been seen since the directive began', () => {
        expect(lootLeft(task, ctx({ intel: intel({ lastSeen: 400, loot: 0 }) }))).toBe('unknown');
        expect(lootTask.getSpawnRequests(task, ctx({ intel: intel({ lastSeen: 400, loot: 0 }) }))).toHaveLength(1);
    });
});

describe('lootTask.decide', () => {
    test('looters walk to the room, then take from piles there, including the controller container', () => {
        const away = aRoom('W1N1').withMyCreep('l', 20, 20, looter(WorkerState.GATHERING)).build().creepsPresent;
        expect(lootTask.decide(task, ctx({ creeps: away }))).toEqual([
            { kind: 'move', creepName: 'l', target: { x: 25, y: 25, roomName: 'W2N1' }, range: 20 },
        ]);

        const target = aRoom('W2N1').withRcl(3, { my: false, owner: 'them' })
            .withStructure(STRUCTURE_CONTAINER, 24, 24, { owner: 'none', store: energy(1000, 2000) })
            .withMyCreep('l', 25, 25, looter(WorkerState.GATHERING)).build();
        expect(lootTask.decide(task, ctx({ target, creeps: [...target.creepsPresent] }))).toContainEqual(
            { kind: 'withdraw', creepName: 'l', targetId: target.structures[0].id, resource: RESOURCE_ENERGY });
    });

    test('a part-full looter heads home once nothing is left', () => {
        const target = aRoom('W2N1').withMyCreep('l', 25, 25, looter(WorkerState.GATHERING, { store: energy(150, 400) })).build();
        expect(lootTask.decide(task, ctx({ target, creeps: [...target.creepsPresent] }))).toEqual([
            { kind: 'setCreepMemory', creepName: 'l', patch: { state: WorkerState.WORKING, targetId: undefined } },
        ]);
    });

    test('looters retreat while dangerous, delivering what they carry', () => {
        const target = aRoom('W2N1').withHostile(30, 30)
            .withMyCreep('empty', 25, 25, looter(WorkerState.GATHERING))
            .withMyCreep('full', 26, 26, looter(WorkerState.WORKING, { store: energy(400, 400) })).build();
        const c = ctx({ target, creeps: [...target.creepsPresent] });
        expect(lootTask.decide(task, c)).toEqual([
            { kind: 'move', creepName: 'empty', target: { x: 25, y: 25, roomName: 'W1N1' }, range: 20 },
            { kind: 'move', creepName: 'full', target: c.home.structures[0].pos, range: 1 },
        ]);
    });

    test('is done once its directive ends', () => {
        expect(lootTask.isDone(task, ctx())).toBe(false);
        expect(lootTask.isDone(task, { ...ctx(), directives: { d1: { ...directive, status: 'done' } } })).toBe(true);
    });
});
