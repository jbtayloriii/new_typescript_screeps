import { describe, expect, test } from '@jest/globals';
import { aRoom } from 'testing/builders/room_snapshot_builder';
import { RoomSnapshot } from 'snapshot/types';
import { TerrainView } from 'snapshot/world';
import { BARRIER_BASE_COST, BREACH_POWER, planBreach } from './breach';
import { RoomSide } from './types';

const OPEN: TerrainView = { isWall: () => false, isSwamp: () => false };

/** A ring of their walls at range `r` around (cx, cy), with some tiles swapped for other structures. */
function walled(cx: number, cy: number, r: number, hits: number,
    swaps: Record<string, { type: StructureConstant; hits: number }> = {}) {
    const room = aRoom('W3N3').withSpawn(cx, cy, { owner: 'other' });
    for (let y = cy - r; y <= cy + r; y++) {
        for (let x = cx - r; x <= cx + r; x++) {
            if (Math.max(Math.abs(x - cx), Math.abs(y - cy)) !== r) {
                continue;
            }
            const swap = swaps[`${x},${y}`];
            room.withStructure(swap?.type ?? STRUCTURE_WALL, x, y,
                { owner: swap?.type === STRUCTURE_RAMPART ? 'other' : 'none', hits: swap?.hits ?? hits, hitsMax: 300_000_000 });
        }
    }
    return room;
}

function plan(room: RoomSnapshot, entrance: RoomSide | 'any' = 'left', terrain: TerrainView = OPEN) {
    const objectives = room.structures
        .filter(s => s.structureType === STRUCTURE_SPAWN || s.structureType === STRUCTURE_TOWER)
        .map(s => ({ id: s.id, x: s.pos.x, y: s.pos.y }));
    return planBreach({ terrain, structures: room.structures, objectives, entrance });
}

describe('planBreach', () => {
    test('nothing to break in an open room', () => {
        const result = plan(aRoom('W3N3').withSpawn(25, 25, { owner: 'other' }).build());
        expect(result).toMatchObject({ entrance: 'left', barriers: [], paths: [], breakTicks: 0, unreachable: [] });
    });

    test('breaks the weakest way in: a rampart rather than walls', () => {
        const room = walled(25, 25, 3, 10_000_000, { '22,25': { type: STRUCTURE_RAMPART, hits: 100_000 } }).build();
        const result = plan(room);
        expect(result.barriers).toEqual([{ x: 22, y: 25, hits: 100_000, type: STRUCTURE_RAMPART }]);
        expect(result.breakTicks).toBe(Math.ceil(100_000 / BREACH_POWER));
        expect(result.paths).toHaveLength(1);
        // From the left edge to next to the spawn, through the rampart.
        const path = result.paths[0];
        expect(path[0] % 50).toBe(0);
        expect(path).toContain(25 * 50 + 22);
    });

    test('the side units come in by decides which barrier to break', () => {
        const swaps = {
            '22,25': { type: STRUCTURE_RAMPART, hits: 100_000 },
            '28,25': { type: STRUCTURE_RAMPART, hits: 100_000 },
        };
        expect(plan(walled(25, 25, 3, 10_000_000, swaps).build(), 'left').barriers.map(b => b.x)).toEqual([22]);
        expect(plan(walled(25, 25, 3, 10_000_000, swaps).build(), 'right').barriers.map(b => b.x)).toEqual([28]);
    });

    test('breaks a weak wall rather than walking a long way round', () => {
        // Their wall across the room at x 10, except a gap at the bottom.
        const room = aRoom('W3N3').withSpawn(25, 10, { owner: 'other' });
        for (let y = 1; y <= 47; y++) {
            room.withStructure(STRUCTURE_WALL, 10, y, { owner: 'none', hits: 1000 });
        }
        // Breaking 1,000 hits costs BARRIER_BASE_COST + 1 ticks, far less than walking round.
        const result = plan(room.build());
        expect(result.barriers).toHaveLength(1);
        expect(result.breakTicks).toBe(1);
        expect(BARRIER_BASE_COST).toBeGreaterThan(1);
    });

    test("an objective's own rampart is in the breach, after the path to it", () => {
        const room = walled(25, 25, 3, 10_000_000, { '22,25': { type: STRUCTURE_RAMPART, hits: 100_000 } })
            .withStructure(STRUCTURE_RAMPART, 25, 25, { owner: 'other', hits: 500_000 })
            .build();
        expect(plan(room).barriers.map(b => [b.x, b.y, b.hits])).toEqual([[22, 25, 100_000], [25, 25, 500_000]]);
    });

    test('objectives behind the same wall share the breach', () => {
        const room = walled(25, 25, 3, 10_000_000, { '22,25': { type: STRUCTURE_RAMPART, hits: 100_000 } })
            .withTower(26, 26, { owner: 'other' })
            .build();
        const result = plan(room);
        expect(result.barriers).toHaveLength(1);
        expect(result.unreachable).toEqual([]);
    });

    test('an objective walled in by terrain is unreachable', () => {
        const terrain: TerrainView = {
            isWall: (x, y) => Math.max(Math.abs(x - 25), Math.abs(y - 25)) === 2,
            isSwamp: () => false,
        };
        const room = aRoom('W3N3').withSpawn(25, 25, { owner: 'other' }).build();
        expect(plan(room, 'left', terrain).unreachable).toEqual([room.structures[0].id]);
    });

    test('a side with no exits falls back to any exit', () => {
        const terrain: TerrainView = { isWall: (x) => x === 0, isSwamp: () => false };
        const result = plan(aRoom('W3N3').withSpawn(25, 25, { owner: 'other' }).build(), 'left', terrain);
        expect(result.entrance).toBe('any');
        expect(result.unreachable).toEqual([]);
    });

    test('our own ramparts, roads and containers are walkable', () => {
        const room = walled(25, 25, 3, 10_000_000, {
            '22,24': { type: STRUCTURE_ROAD, hits: 5000 },
            '22,25': { type: STRUCTURE_CONTAINER, hits: 5000 },
        }).build();
        expect(plan(room).barriers).toEqual([]);
    });
});
