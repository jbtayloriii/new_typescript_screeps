import { beforeEach, describe, expect, test } from '@jest/globals';
import { mockGlobal, mockInstanceOf } from 'screeps-jest';
import { loadTestRoom, TEST_ROOM_SPAWNS } from 'pathfinding/testdata/test_rooms';
import { aBaseMemory } from 'testing/builders/context';
import { aRoom } from 'testing/builders/room_snapshot_builder';
import { worldOf } from 'testing/builders/world';
import { initRooms } from 'testing/mocks';
import { surveyBase, surveyHighways } from './survey';

const open = () => Array.from({ length: 50 }, () => Array<number>(50).fill(0));
const walled = () => Array.from({ length: 50 }, () => Array<number>(50).fill(TERRAIN_MASK_WALL));
const spawn = TEST_ROOM_SPAWNS.W11S14;
const exits = { W11S14: ['W10S14', 'W11S13'], W11S13: ['W10S13'], W10S14: ['W10S13'], W10S13: ['W10S14'] };
const world = (tick: number) => worldOf([aRoom('W11S14').withTick(tick).withRcl(8).build()], { exits });

describe('surveyBase', () => {
    const room = mockInstanceOf<Room>({ name: 'W11S14', controller: undefined });
    const layout = { 4: ['19_20_T'], 5: ['20_20_R'], 8: ['20_19_P'] };

    test("fills in the operator's tile for bases planned before it was saved, once", () => {
        const memory = aBaseMemory({ baseLayout: layout, sourceDistances: {} });
        surveyBase(room, memory);
        expect(memory.operatorTile).toEqual({ x: 20, y: 20 });
        const none = aBaseMemory({ baseLayout: layout, sourceDistances: {}, operatorTile: null });
        surveyBase(room, none);
        expect(none.operatorTile).toBeNull();
    });
});

describe('surveyHighways', () => {
    beforeEach(() => {
        mockGlobal<Game>('Game', { rooms: {} }, true);
        // The PathFinder port gives up if a path can touch a room it has no terrain for, so
        // everything around the base and W10S14 is solid wall.
        const around = ['W13', 'W12', 'W11', 'W10', 'W9', 'W8'].flatMap(x => ['S12', 'S13', 'S14', 'S15', 'S16'].map(y => x + y));
        const terrain: Record<RoomName, number[][]> = { W11S14: loadTestRoom('W11S14').terrainGrid, W10S14: open() };
        initRooms(around.map(room => ({ room, terrain: terrain[room] ?? walled() })));
    });

    test('searches one path a tick, from real terrain, and leaves out rooms it cannot reach', () => {
        const memory = aBaseMemory({ initialSpawn: `${spawn.x}_${spawn.y}` });
        surveyHighways('W11S14', memory, world(1), {}, true);
        expect(memory.highways!.queue).toEqual(['W10S13']);
        const path = memory.highways!.paths.W10S14;
        // The spawn is at x = 12, so at least 37 tiles from the right-hand exit.
        expect(path.ticks).toBeGreaterThanOrEqual(37);
        expect(path.ticks).toBeLessThan(200);
        expect(path.exits).toHaveLength(1);
        expect(path.exits[0]).toMatchObject({ x: 49, roomName: 'W11S14' });

        surveyHighways('W11S14', memory, world(2), {}, true);
        expect(memory.highways!.queue).toEqual([]);
        expect(Object.keys(memory.highways!.paths)).toEqual(['W10S14']);
        expect(JSON.parse(JSON.stringify(memory.highways))).toEqual(memory.highways);
    });

    test('drops the survey when the base stops scouting', () => {
        const memory = aBaseMemory({ highways: { plannedAt: 1, queue: [], paths: {} } });
        surveyHighways('W11S14', memory, world(1), {}, false);
        expect(memory).not.toHaveProperty('highways');
    });
});
