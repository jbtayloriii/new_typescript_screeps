import { describe, expect, test } from '@jest/globals';
import { mockInstanceOf, mockStructure } from 'screeps-jest';
import { buildRoomSnapshot, countOpenSpots, openTilesAround } from './build_snapshot';

const pos = (x: number, y: number) => ({ x, y, roomName: 'W1N1' });
const store = (energy: number, capacity: number) => ({ [RESOURCE_ENERGY]: energy, getCapacity: () => capacity, getFreeCapacity: () => capacity - energy });

function mockRoom(found: { [findType: number]: unknown[] }, controller?: StructureController): Room {
    return mockInstanceOf<Room>({
        name: 'W1N1',
        energyAvailable: 250,
        energyCapacityAvailable: 300,
        controller,
        find: ((type: number) => found[type] ?? []) as Room['find'],
        // A wall column at x = 4, next to the test source at (5, 5)
        getTerrain: () => ({ get: (x: number) => x === 4 ? TERRAIN_MASK_WALL : 0 }),
    });
}

describe('buildRoomSnapshot', () => {
    test('copies room-level fields and the controller', () => {
        const controller = mockStructure(STRUCTURE_CONTROLLER, {
            id: 'ctrl' as Id<StructureController>,
            pos: pos(20, 20),
            my: true, level: 3, progress: 10, progressTotal: 100, ticksToDowngrade: 5000,
            owner: { username: 'me' }, reservation: undefined,
            safeMode: undefined, safeModeAvailable: 2, safeModeCooldown: 100,
        });
        const snapshot = buildRoomSnapshot(mockRoom({ [FIND_STRUCTURES]: [controller] }, controller), 42);

        expect(snapshot.name).toBe('W1N1');
        expect(snapshot.tick).toBe(42);
        expect(snapshot.energyAvailable).toBe(250);
        expect(snapshot.energyCapacityAvailable).toBe(300);
        expect(snapshot.controller).toEqual({
            id: 'ctrl', pos: pos(20, 20), my: true, level: 3, progress: 10, progressTotal: 100, ticksToDowngrade: 5000,
            owner: 'me', reservation: undefined, safeMode: undefined, safeModeAvailable: 2, safeModeCooldown: 100,
        });
        // The controller is not duplicated in structures
        expect(snapshot.structures).toEqual([]);
    });

    test('has a null controller in rooms without one', () => {
        expect(buildRoomSnapshot(mockRoom({}), 1).controller).toBeNull();
    });

    test('maps structures with ownership, stores and spawning state', () => {
        const spawn = mockStructure(STRUCTURE_SPAWN, {
            id: 'spawn' as Id<StructureSpawn>, pos: pos(10, 10), hits: 5000, hitsMax: 5000,
            my: true, store: store(200, 300), spawning: null,
        });
        const enemyTower = mockStructure(STRUCTURE_TOWER, {
            id: 'tower' as Id<StructureTower>, pos: pos(11, 11), hits: 3000, hitsMax: 3000,
            my: false, store: store(0, 1000),
        });
        const road = mockStructure(STRUCTURE_ROAD, {
            id: 'road' as Id<StructureRoad>, pos: pos(12, 12), hits: 100, hitsMax: 5000,
        });

        const snapshot = buildRoomSnapshot(mockRoom({ [FIND_STRUCTURES]: [spawn, enemyTower, road] }), 1);

        expect(snapshot.structures).toEqual([
            { id: 'spawn', structureType: STRUCTURE_SPAWN, pos: pos(10, 10), hits: 5000, hitsMax: 5000, owner: 'me', store: { energy: 200, energyCapacity: 300, freeCapacity: 100 }, spawning: false },
            { id: 'tower', structureType: STRUCTURE_TOWER, pos: pos(11, 11), hits: 3000, hitsMax: 3000, owner: 'other', store: { energy: 0, energyCapacity: 1000, freeCapacity: 1000 } },
            { id: 'road', structureType: STRUCTURE_ROAD, pos: pos(12, 12), hits: 100, hitsMax: 5000, owner: 'none' },
        ]);
    });

    test('records the creep a busy spawn is spawning', () => {
        const spawn = mockStructure(STRUCTURE_SPAWN, {
            id: 'spawn' as Id<StructureSpawn>, pos: pos(10, 10), hits: 5000, hitsMax: 5000,
            my: true, store: store(0, 300), spawning: { name: 'haul_1', needTime: 27, remainingTime: 12 } as Spawning,
        });
        const [snapshot] = buildRoomSnapshot(mockRoom({ [FIND_STRUCTURES]: [spawn] }), 1).structures;
        expect(snapshot).toMatchObject({ spawning: true, spawningCreep: { name: 'haul_1', needTime: 27, remainingTime: 12 } });
    });

    test('maps sources and construction sites', () => {
        const source = mockInstanceOf<Source>({ id: 'src' as Id<Source>, pos: pos(5, 5), energy: 1000, energyCapacity: 3000 });
        const site = mockInstanceOf<ConstructionSite>({
            id: 'site' as Id<ConstructionSite>, structureType: STRUCTURE_EXTENSION, pos: pos(6, 6), progress: 5, progressTotal: 3000,
        });

        const snapshot = buildRoomSnapshot(mockRoom({ [FIND_SOURCES]: [source], [FIND_MY_CONSTRUCTION_SITES]: [site] }), 1);

        expect(snapshot.sources).toMatchObject([{ id: 'src', pos: pos(5, 5), energy: 1000, energyCapacity: 3000, openSpots: 5 }]);
        // Within range 2 of 5,5: 24 tiles, less the 5 walls at x = 4.
        expect(snapshot.sources[0].openTiles).toHaveLength(19);
        expect(snapshot.sources[0].openTiles).not.toContainEqual({ x: 4, y: 5 });
        expect(snapshot.constructionSites).toEqual([
            { id: 'site', structureType: STRUCTURE_EXTENSION, pos: pos(6, 6), progress: 5, progressTotal: 3000 },
        ]);
    });

    test('maps creeps, counting only active body parts', () => {
        const memory = { taskName: 'W1N1_1_0' } as CreepMemory;
        const mine = mockInstanceOf<Creep>({
            id: 'mine' as Id<Creep>, name: 'Harvester1', pos: pos(7, 7), hits: 300, hitsMax: 300,
            body: [{ type: WORK, hits: 100 }, { type: WORK, hits: 0 }, { type: CARRY, hits: 100 }, { type: MOVE, hits: 100 }],
            store: store(25, 50), spawning: false, ticksToLive: 1200, memory,
        });
        const hostile = mockInstanceOf<Creep>({
            id: 'bad' as Id<Creep>, name: 'Invader1', pos: pos(8, 8), hits: 100, hitsMax: 200,
            body: [{ type: ATTACK, hits: 100 }], store: store(0, 0), spawning: false, ticksToLive: 500,
            owner: { username: 'Invader' },
        });

        const snapshot = buildRoomSnapshot(mockRoom({ [FIND_MY_CREEPS]: [mine], [FIND_HOSTILE_CREEPS]: [hostile] }), 1);

        expect(snapshot.creepsPresent).toEqual([{
            id: 'mine', name: 'Harvester1', pos: pos(7, 7), hits: 300, hitsMax: 300,
            activeParts: { [WORK]: 1, [CARRY]: 1, [MOVE]: 1 },
            store: { energy: 25, energyCapacity: 50, freeCapacity: 25 }, spawning: false, ticksToLive: 1200, memory,
        }]);
        expect(snapshot.hostileCreeps).toEqual([{
            id: 'bad', name: 'Invader1', pos: pos(8, 8), hits: 100, hitsMax: 200,
            activeParts: { [ATTACK]: 1 },
            store: { energy: 0, energyCapacity: 0, freeCapacity: 0 }, spawning: false, ticksToLive: 500, owner: 'Invader',
        }]);
    });

    test('maps ruins with their energy', () => {
        const ruin = mockInstanceOf<Ruin>({ id: 'ruin' as Id<Ruin>, pos: pos(9, 9), store: { [RESOURCE_ENERGY]: 75 } });
        const snapshot = buildRoomSnapshot(mockRoom({ [FIND_RUINS]: [ruin] }), 1);
        expect(snapshot.ruins).toEqual([{ id: 'ruin', pos: pos(9, 9), energy: 75 }]);
    });

    test('maps tombstones with their energy', () => {
        const tombstone = mockInstanceOf<Tombstone>({ id: 'tomb' as Id<Tombstone>, pos: pos(8, 8), store: { [RESOURCE_ENERGY]: 40 } });
        const snapshot = buildRoomSnapshot(mockRoom({ [FIND_TOMBSTONES]: [tombstone] }), 1);
        expect(snapshot.tombstones).toEqual([{ id: 'tomb', pos: pos(8, 8), energy: 40 }]);
    });

    test('maps what stores hold besides energy, leaving out empty amounts', () => {
        const withPower = (energy: number, power: number) => ({ ...store(energy, 1000), [RESOURCE_POWER]: power });
        const storage = mockStructure(STRUCTURE_STORAGE, {
            id: 'storage' as Id<StructureStorage>, pos: pos(10, 10), hits: 10000, hitsMax: 10000, my: true, store: withPower(500, 300),
        });
        const powerSpawn = mockStructure(STRUCTURE_POWER_SPAWN, {
            id: 'ps' as Id<StructurePowerSpawn>, pos: pos(11, 10), hits: 5000, hitsMax: 5000, my: true, store: withPower(50, 0),
        });
        const ruin = mockInstanceOf<Ruin>({ id: 'ruin' as Id<Ruin>, pos: pos(9, 9), store: withPower(0, 2000) });
        const tombstone = mockInstanceOf<Tombstone>({ id: 'tomb' as Id<Tombstone>, pos: pos(8, 8), store: withPower(0, 40) });
        const hauler = mockInstanceOf<Creep>({
            id: 'h' as Id<Creep>, name: 'h', pos: pos(7, 7), hits: 100, hitsMax: 100, body: [{ type: CARRY, hits: 100 }],
            store: withPower(0, 50), spawning: false, ticksToLive: 100, memory: {} as CreepMemory,
        });

        const snapshot = buildRoomSnapshot(mockRoom({
            [FIND_STRUCTURES]: [storage, powerSpawn], [FIND_RUINS]: [ruin], [FIND_TOMBSTONES]: [tombstone], [FIND_MY_CREEPS]: [hauler],
        }), 1);

        expect(snapshot.structures[0]).toMatchObject({ store: { energy: 500 }, resources: { [RESOURCE_POWER]: 300 } });
        expect(snapshot.structures[1]).not.toHaveProperty('resources');
        expect(snapshot.ruins[0]).toMatchObject({ energy: 0, resources: { [RESOURCE_POWER]: 2000 } });
        expect(snapshot.tombstones[0].resources).toEqual({ [RESOURCE_POWER]: 40 });
        expect(snapshot.creepsPresent[0].resources).toEqual({ [RESOURCE_POWER]: 50 });
    });

    test('maps power banks', () => {
        const bank = mockStructure(STRUCTURE_POWER_BANK, {
            id: 'bank' as Id<StructurePowerBank>, pos: pos(5, 20), hits: 1500000, hitsMax: 2000000, my: false, power: 3200, ticksToDecay: 4100,
        });
        const snapshot = buildRoomSnapshot(mockRoom({ [FIND_STRUCTURES]: [bank] }), 1);
        expect(snapshot.structures).toEqual([{
            id: 'bank', structureType: STRUCTURE_POWER_BANK, pos: pos(5, 20), hits: 1500000, hitsMax: 2000000, owner: 'other',
            powerBank: { power: 3200, ticksToDecay: 4100, openSpots: 5 },
        }]);
    });

    test('copies reservations and dropped resources', () => {
        const controller = mockStructure(STRUCTURE_CONTROLLER, {
            id: 'ctrl' as Id<StructureController>, pos: pos(20, 20), my: false, level: 0, progress: 0, progressTotal: 0,
            ticksToDowngrade: 0, owner: undefined, reservation: { username: 'them', ticksToEnd: 1234 },
            safeMode: undefined, safeModeAvailable: 0, safeModeCooldown: undefined,
        });
        const drop = mockInstanceOf<Resource>({ id: 'drop' as Id<Resource>, pos: pos(3, 3), resourceType: RESOURCE_ENERGY, amount: 120 });
        const snapshot = buildRoomSnapshot(mockRoom({ [FIND_DROPPED_RESOURCES]: [drop] }, controller), 1);

        expect(snapshot.controller).toMatchObject({ owner: undefined, reservation: { username: 'them', ticksToEnd: 1234 } });
        expect(snapshot.droppedResources).toEqual([{ id: 'drop', pos: pos(3, 3), resourceType: RESOURCE_ENERGY, amount: 120 }]);
    });

    test('produces JSON-safe data', () => {
        const source = mockInstanceOf<Source>({ id: 'src' as Id<Source>, pos: pos(5, 5), energy: 1000, energyCapacity: 3000 });
        const snapshot = buildRoomSnapshot(mockRoom({ [FIND_SOURCES]: [source] }), 1);
        expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot);
    });

    test('openTilesAround skips walls, the center and tiles outside the room', () => {
        expect(openTilesAround({ x: 10, y: 10 }, 2, () => false)).toHaveLength(24);
        expect(openTilesAround({ x: 0, y: 0 }, 2, () => false)).toHaveLength(8);
        expect(openTilesAround({ x: 10, y: 10 }, 2, (x, y) => !(x === 12 && y === 8))).toEqual([{ x: 12, y: 8 }]);
    });

    test('countOpenSpots skips walls, the center and tiles outside the room', () => {
        expect(countOpenSpots({ x: 10, y: 10 }, () => false)).toBe(8);
        expect(countOpenSpots({ x: 0, y: 0 }, () => false)).toBe(3);
        expect(countOpenSpots({ x: 10, y: 10 }, (x, y) => !(x === 11 && y === 11))).toBe(1);
    });
});

