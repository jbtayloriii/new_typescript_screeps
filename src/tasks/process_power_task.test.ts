import { describe, expect, test } from '@jest/globals';
import { aBaseMemory, aTaskContext } from 'testing/builders/context';
import { aRoom, energy, RoomSnapshotBuilder } from 'testing/builders/room_snapshot_builder';
import { MyCreepSnapshot } from 'snapshot/types';
import {
    isLoading, OPERATOR_PRIORITY, operatorTile, OperatorState, OPERATOR_BODY, PROCESS_POWER_START, PROCESS_POWER_STOP,
    processPowerStatus, processPowerTask,
} from './process_power_task';
import { ProcessPowerTaskMemory } from './types';

const task: ProcessPowerTaskMemory = { name: 'pp', roomName: 'W1N1', type: 'processPower' };
const CENTER = { x: 20, y: 20, roomName: 'W1N1' };

interface Setup { stored?: number; stock?: number; power?: number; spawnEnergy?: number; rcl?: number; at?: [number, number] }

/** A core around 20,20: storage left of the center, power spawn above it, spawn and terminal elsewhere in the ring. */
function core({ stored = 200000, stock = 1000, power = 0, spawnEnergy = 0, rcl = 8, at = [20, 19] }: Setup = {}): RoomSnapshotBuilder {
    return aRoom().withRcl(rcl, { pos: { x: 40, y: 40, roomName: 'W1N1' } })
        .withSpawn(21, 21)
        .withStructure(STRUCTURE_TERMINAL, 21, 20)
        .withStructure(STRUCTURE_STORAGE, 19, 20, {
            id: 'st' as Id<Structure>, store: energy(stored, 1000000), ...(stock > 0 ? { resources: { [RESOURCE_POWER]: stock } } : {}),
        })
        .withStructure(STRUCTURE_POWER_SPAWN, at[0], at[1], {
            id: 'ps' as Id<Structure>, store: energy(spawnEnergy, 5000), ...(power > 0 ? { resources: { [RESOURCE_POWER]: power } } : {}),
        });
}
const operator = (overrides: Partial<MyCreepSnapshot> = {}): Partial<MyCreepSnapshot> => ({
    store: energy(0, 800), memory: { taskName: 'pp', baseRoomName: 'W1N1', state: OperatorState.LOADING }, ...overrides,
});
const baseMemory = aBaseMemory({ operatorTile: { x: 20, y: 20 } });
const decide = (setup: Setup, creep?: Partial<MyCreepSnapshot>, x = 20, y = 20) => {
    const room = core(setup);
    return processPowerTask.decide(task, aTaskContext((creep ? room.withMyCreep('op', x, y, creep) : room).build(), { baseMemory }));
};
const take = (resource: ResourceConstant, amount: number) => ({ kind: 'withdraw', creepName: 'op', targetId: 'st', resource, amount });
const give = (resource: ResourceConstant) => ({ kind: 'transfer', creepName: 'op', targetId: 'ps', resource });

describe('processing', () => {
    const process = { kind: 'processPower', powerSpawnId: 'ps' };

    test('runs while the power spawn holds 1 power and 50 energy, without a creep', () => {
        expect(decide({ power: 1, spawnEnergy: 50, stock: 0, stored: 0 })).toEqual([process]);
        expect(decide({ power: 1, spawnEnergy: 49 })).toEqual([]);
        expect(decide({ power: 0, spawnEnergy: 5000 })).toEqual([]);
    });
});

describe('spawning the operator', () => {
    const requests = (setup: Setup) => processPowerTask.getSpawnRequests(task, aTaskContext(core(setup).build(), { baseMemory }));

    test('one, with power in stock and plenty of energy', () => {
        expect(requests({})).toEqual([{ taskName: 'pp', priority: OPERATOR_PRIORITY, body: OPERATOR_BODY }]);
        expect(requests({ stock: 0 })).toEqual([]);
        expect(requests({ stored: PROCESS_POWER_START - 1 })).toEqual([]);
        expect(processPowerTask.getSpawnRequests(task, aTaskContext(core().withMyCreep('op', 20, 20, operator()).build()))).toEqual([]);
    });

    test('none without a tile touching both storage and power spawn', () => {
        expect(requests({ at: [30, 30] })).toEqual([]);
    });
});

describe('operatorTile', () => {
    const tileWith = (operatorTileMemory: BaseMemory['operatorTile'], setup: Setup = {}) => {
        const home = core(setup).build();
        const find = (type: StructureConstant) => home.structures.find(s => s.structureType === type)!;
        return operatorTile(aTaskContext(home, { baseMemory: aBaseMemory({ operatorTile: operatorTileMemory }) }),
            find(STRUCTURE_STORAGE), find(STRUCTURE_POWER_SPAWN));
    };

    test("the layout's, if it touches both as built", () => {
        expect(tileWith({ x: 20, y: 20 })).toEqual(CENTER);
        expect(tileWith({ x: 20, y: 20 }, { at: [30, 30] })).toBeUndefined();
        expect(tileWith(null)).toBeUndefined();
        expect(tileWith(undefined)).toBeUndefined();
    });
});

describe('the operator', () => {
    test('loads power first, exactly what fits, then the energy it needs', () => {
        expect(decide({ power: 30 }, operator())).toEqual([take(RESOURCE_POWER, 70)]);
        expect(decide({ stock: 20 }, operator())).toEqual([take(RESOURCE_POWER, 20)]);
        expect(decide({ power: 80 }, operator())).toEqual([take(RESOURCE_ENERGY, 800)]);
    });

    test('delivers what it carries', () => {
        expect(decide({}, operator({ store: { energy: 0, energyCapacity: 800, freeCapacity: 700 }, resources: { [RESOURCE_POWER]: 100 } })))
            .toEqual([give(RESOURCE_POWER)]);
        expect(decide({ power: 20 }, operator({ store: energy(800, 800) }))).toEqual([give(RESOURCE_ENERGY)]);
    });

    test('takes no more energy than the power left needs, and waits while the power spawn is full', () => {
        expect(decide({ power: 60, stock: 0, spawnEnergy: 2900 }, operator())).toContainEqual(take(RESOURCE_ENERGY, 100));
        expect(decide({ power: 60, stock: 0, spawnEnergy: 3000 }, operator()).filter(i => i.kind === 'withdraw')).toEqual([]);
        expect(decide({ power: 60, spawnEnergy: 4300 }, operator()).filter(i => i.kind === 'withdraw')).toEqual([]);
    });

    test('takes nothing when about to die, but still delivers', () => {
        expect(decide({}, operator({ ticksToLive: 49 }))).toEqual([]);
        expect(decide({}, operator({ ticksToLive: 5, store: energy(800, 800) }))).toEqual([give(RESOURCE_ENERGY)]);
    });

    test('goes to its tile, working on the way once in range', () => {
        const move = { kind: 'move', creepName: 'op', target: CENTER, range: 0 };
        expect(decide({}, operator(), 25, 25)).toEqual([move]);
        expect(decide({}, operator(), 19, 21)).toEqual([take(RESOURCE_POWER, 100), move]);
    });

    test('stops loading below one energy level and starts again above a higher one', () => {
        const between = (PROCESS_POWER_START + PROCESS_POWER_STOP) / 2;
        expect(isLoading(OperatorState.LOADING, between)).toBe(true);
        expect(isLoading(OperatorState.PAUSED, between)).toBe(false);
        expect(isLoading(OperatorState.PAUSED, PROCESS_POWER_START)).toBe(true);
        expect(decide({ stored: PROCESS_POWER_STOP - 1 }, operator()))
            .toEqual([{ kind: 'setCreepMemory', creepName: 'op', patch: { state: OperatorState.PAUSED } }]);
    });
});

describe('the task', () => {
    test('ends without a usable power spawn or a storage', () => {
        const done = (room: RoomSnapshotBuilder) => processPowerTask.isDone(task, aTaskContext(room.build()));
        expect(done(core())).toBe(false);
        expect(done(core({ rcl: 7 }))).toBe(true);
        expect(done(aRoom().withRcl(8).withStructure(STRUCTURE_POWER_SPAWN, 20, 20))).toBe(true);
    });

    test('says what it is waiting for', () => {
        const status = (setup: Setup) => processPowerStatus(aTaskContext(core(setup).build(), { baseMemory }));
        expect(status({ stock: 0 })).toBe('no power');
        expect(status({ stock: 900, power: 50 })).toBe('950 power');
        expect(status({ stock: 900, at: [30, 30] })).toBe('900 power, no operator tile');
        expect(status({ stock: 900, stored: 5000 })).toBe('900 power, waiting for 100k energy');
    });
});
