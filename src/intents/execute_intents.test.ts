import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { mockGlobal, mockInstanceOf } from 'screeps-jest';
import { executeIntents, nextRouteRoom } from './execute_intents';
import { Intent } from './types';

const sourceId = 'source' as Id<Source>;
const towerId = 'tower' as Id<StructureTower>;
const hostileId = 'hostile' as Id<Creep>;
const spawnId = 'spawn' as Id<StructureSpawn>;

let creep: Creep;
let objects: Record<string, unknown>;

beforeEach(() => {
    creep = mockInstanceOf<Creep>({
        harvest: () => OK,
        moveTo: () => OK,
        say: () => OK,
        upgradeController: () => ERR_NOT_IN_RANGE,
    });
    objects = {
        [sourceId]: mockInstanceOf<Source>({ id: sourceId }),
        [hostileId]: mockInstanceOf<Creep>({ id: hostileId }),
        [towerId]: mockInstanceOf<StructureTower>({ id: towerId, attack: () => OK }),
        [spawnId]: mockInstanceOf<StructureSpawn>({ id: spawnId, spawnCreep: () => OK }),
    };
    mockGlobal<Game>('Game', {
        creeps: { c1: creep },
        rooms: {},
        getObjectById: ((id: string) => objects[id] ?? null) as Game['getObjectById'],
    }, /* allowUndefinedAccess= */ true); // so missing creeps/rooms read as undefined
});

describe('executeIntents', () => {
    test('calls the matching API and returns its code, in order', () => {
        const intents: Intent[] = [
            { kind: 'harvest', creepName: 'c1', targetId: sourceId },
            { kind: 'upgrade', creepName: 'c1', targetId: 'ctrl' as Id<StructureController> },
        ];
        objects['ctrl'] = mockInstanceOf<StructureController>({ id: 'ctrl' });

        const results = executeIntents(intents);

        expect(results.map(r => r.code)).toEqual([OK, ERR_NOT_IN_RANGE]);
        expect(results.map(r => r.intent)).toEqual(intents);
        expect(creep.harvest).toHaveBeenCalledWith(objects[sourceId]);
    });

    test('moves to a RoomPosition with the given range', () => {
        executeIntents([{ kind: 'move', creepName: 'c1', target: { x: 5, y: 6, roomName: 'W1N1' }, range: 3 }]);

        const [target, opts] = (creep.moveTo as jest.Mock).mock.calls[0] as [RoomPosition, MoveToOpts];
        expect([target.x, target.y, target.roomName]).toEqual([5, 6, 'W1N1']);
        expect(opts).toEqual({ range: 3 });
    });

    test('runs tower and spawn intents', () => {
        const memory = { taskName: 't' } as CreepMemory;
        const results = executeIntents([
            { kind: 'towerAttack', towerId, targetId: hostileId },
            { kind: 'spawn', spawnId, body: [WORK, MOVE], name: 'n', memory },
        ]);

        expect(results.map(r => r.code)).toEqual([OK, OK]);
        expect((objects[towerId] as StructureTower).attack).toHaveBeenCalledWith(objects[hostileId]);
        expect((objects[spawnId] as StructureSpawn).spawnCreep).toHaveBeenCalledWith([WORK, MOVE], 'n', { memory });
    });

    test('returns error codes for missing creeps and targets instead of throwing', () => {
        const results = executeIntents([
            { kind: 'harvest', creepName: 'gone', targetId: sourceId },
            { kind: 'harvest', creepName: 'c1', targetId: 'missing' as Id<Source> },
            { kind: 'towerAttack', towerId: 'missing' as Id<StructureTower>, targetId: hostileId },
            { kind: 'createConstructionSite', pos: { x: 1, y: 1, roomName: 'W9N9' }, structureType: STRUCTURE_ROAD },
        ]);

        expect(results.map(r => r.code)).toEqual([ERR_NOT_FOUND, ERR_INVALID_TARGET, ERR_NOT_FOUND, ERR_NOT_FOUND]);
        expect(creep.harvest).not.toHaveBeenCalled();
    });

    test('recycles at a spawn and merges memory patches', () => {
        (objects[spawnId] as Record<string, unknown>).recycleCreep = jest.fn(() => OK);
        const memory = { taskName: 'old', baseRoomName: 'W1N1', state: 1 } as CreepMemory;
        (global as unknown as { Memory: Memory }).Memory = { creeps: { c1: memory } } as unknown as Memory;

        const results = executeIntents([
            { kind: 'recycle', spawnId, creepName: 'c1' },
            { kind: 'setCreepMemory', creepName: 'c1', patch: { taskName: 'new', state: undefined } },
            { kind: 'setCreepMemory', creepName: 'gone', patch: { taskName: 'new' } },
        ]);

        expect(results.map(r => r.code)).toEqual([OK, OK, ERR_NOT_FOUND]);
        expect(memory).toEqual({ taskName: 'new', baseRoomName: 'W1N1' });
    });

    test('activates safe mode and logs why', () => {
        const log = { lastReportedDate: -1, infoMessages: [] as string[], warningMessages: [] as string[] };
        const journal = { pending: [] };
        mockGlobal<Memory>('Memory', { log, journal });
        (Game as { time: number }).time = 500;
        objects['ctrl'] = mockInstanceOf<StructureController>({
            id: 'ctrl', activateSafeMode: () => OK, room: mockInstanceOf<Room>({ name: 'W1N1' }),
        });
        const intent: Intent = { kind: 'activateSafeMode', controllerId: 'ctrl' as Id<StructureController>, reason: 'spawn under attack' };
        expect(executeIntents([intent])[0].code).toBe(OK);
        expect((objects['ctrl'] as StructureController).activateSafeMode).toHaveBeenCalled();
        expect(Memory.log.warningMessages).toEqual(['500 - [W1N1] safe mode activated: spawn under attack']);
        expect(Memory.journal.pending).toEqual([{ tick: 500, kind: 'safeModeActivated', room: 'W1N1', note: 'spawn under attack' }]);
    });

    test('records journal events', () => {
        const journal = { pending: [] };
        mockGlobal<Memory>('Memory', { journal });
        const event = { tick: 7, kind: 'squadArrived', room: 'W2N1', directive: 'd1' } as const;
        expect(executeIntents([{ kind: 'recordEvent', event }])[0].code).toBe(OK);
        expect(Memory.journal.pending).toEqual([event]);
    });

    test('claims controllers and removes flags', () => {
        (creep as unknown as Record<string, unknown>).claimController = jest.fn(() => OK);
        objects['ctrl'] = mockInstanceOf<StructureController>({ id: 'ctrl' });
        const flag = { remove: jest.fn(() => OK) };
        mockGlobal<Game>('Game', {
            creeps: { c1: creep }, rooms: {}, flags: { f1: flag },
            getObjectById: ((id: string) => objects[id] ?? null) as Game['getObjectById'],
        }, true);

        const results = executeIntents([
            { kind: 'claimController', creepName: 'c1', targetId: 'ctrl' as Id<StructureController> },
            { kind: 'removeFlag', flagName: 'f1' },
            { kind: 'removeFlag', flagName: 'missing' },
        ]);
        expect(results.map(r => r.code)).toEqual([OK, OK, ERR_NOT_FOUND]);
        expect(flag.remove).toHaveBeenCalled();
    });

    test('withdraws a given amount', () => {
        (creep as unknown as Record<string, unknown>).withdraw = jest.fn(() => OK);
        objects['st'] = mockInstanceOf<StructureStorage>({ id: 'st' as Id<StructureStorage> });
        executeIntents([{ kind: 'withdraw', creepName: 'c1', targetId: 'st' as Id<StructureStorage>, resource: RESOURCE_POWER, amount: 70 }]);
        expect(creep.withdraw).toHaveBeenCalledWith(objects['st'], RESOURCE_POWER, 70);
    });

    test('processes power and observes rooms', () => {
        const powerSpawnId = 'ps' as Id<StructurePowerSpawn>;
        const observerId = 'obs' as Id<StructureObserver>;
        objects[powerSpawnId] = mockInstanceOf<StructurePowerSpawn>({ id: powerSpawnId, processPower: () => OK });
        objects[observerId] = mockInstanceOf<StructureObserver>({ id: observerId, observeRoom: () => ERR_NOT_IN_RANGE });

        const results = executeIntents([
            { kind: 'processPower', powerSpawnId },
            { kind: 'observeRoom', observerId, roomName: 'W10N1' },
            { kind: 'processPower', powerSpawnId: 'missing' as Id<StructurePowerSpawn> },
            { kind: 'observeRoom', observerId: 'missing' as Id<StructureObserver>, roomName: 'W10N1' },
        ]);

        expect(results.map(r => r.code)).toEqual([OK, ERR_NOT_IN_RANGE, ERR_NOT_FOUND, ERR_NOT_FOUND]);
        expect((objects[powerSpawnId] as StructurePowerSpawn).processPower).toHaveBeenCalled();
        expect((objects[observerId] as StructureObserver).observeRoom).toHaveBeenCalledWith('W10N1');
    });

    test('runs combat intents', () => {
        const fighter = creep as unknown as Record<string, unknown>;
        for (const method of ['attack', 'rangedAttack', 'heal', 'rangedHeal', 'rangedMassAttack', 'attackController', 'reserveController', 'dismantle']) {
            fighter[method] = jest.fn(() => OK);
        }
        objects['ctrl'] = mockInstanceOf<StructureController>({ id: 'ctrl' });
        const ctrl = 'ctrl' as Id<StructureController>;
        const results = executeIntents([
            { kind: 'attack', creepName: 'c1', targetId: hostileId },
            { kind: 'rangedAttack', creepName: 'c1', targetId: hostileId },
            { kind: 'heal', creepName: 'c1', targetId: hostileId },
            { kind: 'rangedHeal', creepName: 'c1', targetId: hostileId },
            { kind: 'rangedMassAttack', creepName: 'c1' },
            { kind: 'attackController', creepName: 'c1', targetId: ctrl },
            { kind: 'reserveController', creepName: 'c1', targetId: ctrl },
            { kind: 'dismantle', creepName: 'c1', targetId: hostileId as unknown as Id<Structure> },
            { kind: 'rangedMassAttack', creepName: 'gone' },
        ]);
        expect(results.map(r => r.code)).toEqual([OK, OK, OK, OK, OK, OK, OK, OK, ERR_NOT_FOUND]);
        expect(fighter.attack).toHaveBeenCalledWith(objects[hostileId]);
    });
});


describe('nextRouteRoom', () => {
    const route = ['W2N1', 'W3N1', 'W3N2'];

    test('the room after the current one, or the first when not on the route', () => {
        expect(nextRouteRoom('W1N1', 'W3N2', route)).toBe('W2N1');
        expect(nextRouteRoom('W2N1', 'W3N2', route)).toBe('W3N1');
        expect(nextRouteRoom('W3N1', 'W3N2', route)).toBe('W3N2');
    });

    test('nothing once in the target room, or without a route', () => {
        expect(nextRouteRoom('W3N2', 'W3N2', route)).toBeUndefined();
        expect(nextRouteRoom('W1N1', 'W3N2', [])).toBeUndefined();
    });
});
