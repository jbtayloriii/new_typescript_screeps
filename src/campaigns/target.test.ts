import { describe, expect, test } from '@jest/globals';
import { aRoom } from 'testing/builders/room_snapshot_builder';
import { worldOf } from 'testing/builders/world';
import { createTestMemory } from 'testing/memory';
import { TerrainView } from 'snapshot/world';
import { CampaignStore } from './store';
import {
    drainTiles, entranceOf, needsScout, objectivesFor, recordTarget, refreshCampaignTargets,
    TARGET_MAX_AGE, TARGET_REFRESH_INTERVAL,
} from './target';
import { Campaign } from './types';

const OPEN: TerrainView = { isWall: () => false, isSwamp: () => false };

function theirRoom() {
    return aRoom('W3N3')
        .withRcl(5, { my: false, owner: 'them' })
        .withSpawn(25, 25, { owner: 'other', id: 'spawn1' as Id<Structure> })
        .withTower(20, 20, { owner: 'other', energy: 800, id: 'tower1' as Id<Structure> })
        .withStructure(STRUCTURE_EXTENSION, 30, 30, { owner: 'other' })
        .withStructure(STRUCTURE_RAMPART, 25, 25, { owner: 'other', hits: 50_000 })
        .withStructure(STRUCTURE_RAMPART, 10, 10, { owner: 'other', hits: 70_000 });
}

describe('objectivesFor', () => {
    const room = theirRoom().withStructure(STRUCTURE_WALL, 5, 5, { owner: 'none' }).build();
    const types = (goal: Campaign['goal']) => objectivesFor(goal, room).map(s => s.structureType).sort();

    test('spawns and towers', () => {
        expect(types({ kind: 'spawnsTowers' })).toEqual([STRUCTURE_SPAWN, STRUCTURE_TOWER]);
    });

    test('everything they own, ramparts only if asked, never the controller', () => {
        expect(types({ kind: 'allOwned' })).toEqual([STRUCTURE_EXTENSION, STRUCTURE_SPAWN, STRUCTURE_TOWER]);
        expect(types({ kind: 'allOwned', ramparts: true })).toEqual(
            [STRUCTURE_EXTENSION, STRUCTURE_RAMPART, STRUCTURE_RAMPART, STRUCTURE_SPAWN, STRUCTURE_TOWER]);
    });

    test('listed types, walls included', () => {
        expect(types({ kind: 'structures', types: [STRUCTURE_WALL, STRUCTURE_EXTENSION] })).toEqual([STRUCTURE_WALL, STRUCTURE_EXTENSION].sort());
    });
});

describe('recordTarget', () => {
    test('objectives with the rampart over them, towers and the owner', () => {
        const target = recordTarget(undefined, theirRoom().build(), { kind: 'spawnsTowers' }, 'left', OPEN, 100);
        expect(target).toMatchObject({
            seenAt: 100,
            owner: 'them',
            objectives: [
                { id: 'spawn1', type: STRUCTURE_SPAWN, x: 25, y: 25, rampartHits: 50_000, lastSeen: 100 },
                { id: 'tower1', type: STRUCTURE_TOWER, x: 20, y: 20, lastSeen: 100 },
            ],
            towers: [{ x: 20, y: 20, energy: 800 }],
        });
        expect(target.objectives[1].rampartHits).toBeUndefined();
        expect(target.breach?.barriers).toEqual([{ x: 25, y: 25, hits: 50_000, type: STRUCTURE_RAMPART }]);
    });

    test('objectives gone from a visible room are marked destroyed; new ones are added', () => {
        const first = recordTarget(undefined, theirRoom().build(), { kind: 'spawnsTowers' }, 'left', OPEN, 100);
        const room = aRoom('W3N3')
            .withSpawn(25, 25, { owner: 'other', id: 'spawn1' as Id<Structure> })
            .withSpawn(30, 25, { owner: 'other', id: 'spawn2' as Id<Structure> })
            .build();
        const second = recordTarget(first, room, { kind: 'spawnsTowers' }, 'left', OPEN, 200);
        expect(second.objectives.map(o => [o.id, o.lastSeen, o.destroyedAt])).toEqual([
            ['spawn1', 200, undefined],
            ['spawn2', 200, undefined],
            ['tower1', 100, 200],
        ]);
        // Stays destroyed at the tick it was first seen gone.
        const third = recordTarget(second, room, { kind: 'spawnsTowers' }, 'left', OPEN, 300);
        expect(third.objectives.find(o => o.id === 'tower1')?.destroyedAt).toBe(200);
    });

    test('the breach is kept, with new hits, until the barriers really change', () => {
        // Hits are compared in steps of about 19%, so a little decay or repair doesn't replan it.
        const goal = { kind: 'spawnsTowers' } as const;
        const first = recordTarget(undefined, theirRoom().build(), goal, 'left', OPEN, 100);
        const repaired = aRoom('W3N3')
            .withSpawn(25, 25, { owner: 'other', id: 'spawn1' as Id<Structure> })
            .withTower(20, 20, { owner: 'other', id: 'tower1' as Id<Structure> })
            .withStructure(STRUCTURE_EXTENSION, 30, 30, { owner: 'other' })
            .withStructure(STRUCTURE_RAMPART, 10, 10, { owner: 'other', hits: 70_000 });
        const slightly = recordTarget(first, repaired.withStructure(STRUCTURE_RAMPART, 25, 25, { owner: 'other', hits: 49_000 }).build(),
            goal, 'left', OPEN, 200);
        expect(slightly.breach?.plannedAt).toBe(100);
        expect(slightly.breach?.barriers[0].hits).toBe(49_000);
        // Another entrance is planned again.
        expect(recordTarget(first, theirRoom().build(), goal, 'right', OPEN, 200).breach?.plannedAt).toBe(200);
    });
});

describe('drainTiles', () => {
    test('just inside the entrance, as far from their towers as possible', () => {
        const tiles = drainTiles(OPEN, 'left', [{ x: 10, y: 10, energy: 1000 }]);
        expect(tiles).toEqual([{ x: 1, y: 48 }, { x: 1, y: 47 }, { x: 1, y: 46 }]);
    });

    test('only next to an exit, to step out by', () => {
        const terrain: TerrainView = { isWall: (x, y) => x === 0 && y > 20, isSwamp: () => false };
        const tiles = drainTiles(terrain, 'left', [{ x: 10, y: 48, energy: 1000 }]);
        expect(tiles[0]).toEqual({ x: 1, y: 1 });
        expect(tiles.every(t => t.y <= 21)).toBe(true);
    });

    test('none without towers; unarmed towers count if none are armed', () => {
        expect(drainTiles(OPEN, 'left', [])).toEqual([]);
        expect(drainTiles(OPEN, 'left', [{ x: 10, y: 10, energy: 0 }])).toHaveLength(3);
    });
});

function setupCampaign(patch: Partial<Campaign> = {}) {
    const memory = createTestMemory();
    const store = new CampaignStore(memory);
    const c = store.add({
        targetRoom: 'W3N3', goal: { kind: 'spawnsTowers' }, leadBase: 'W1N3', helpers: 'auto',
        units: {}, plan: { start: 'scout', nodes: [] },
    }, 1);
    store.update(c.id, patch);
    return { store, id: c.id };
}

describe('refreshCampaignTargets', () => {
    // W1N3 → W2N3 → W3N3, heading west: they come in from the right.
    const routes = { 'W1N3>W3N3': ['W2N3', 'W3N3'] };

    test('plans the approach, and records the target while it is visible', () => {
        const { store, id } = setupCampaign();
        const world = worldOf([theirRoom().withTick(500).build()], { routes });
        refreshCampaignTargets(store, world, {});
        const c = store.get(id)!;
        expect(c.approach).toMatchObject({ from: 'W1N3', entrance: 'right', meeting: { roomName: 'W2N3' } });
        expect(c.target?.seenAt).toBe(500);
        expect(c.target?.breach?.entrance).toBe('right');
        expect(entranceOf(c)).toBe('right');
    });

    test('at most every TARGET_REFRESH_INTERVAL ticks', () => {
        const { store, id } = setupCampaign();
        refreshCampaignTargets(store, worldOf([theirRoom().withTick(500).build()], { routes }), {});
        refreshCampaignTargets(store, worldOf([theirRoom().withTick(510).build()], { routes }), {});
        expect(store.get(id)!.target?.seenAt).toBe(500);
        refreshCampaignTargets(store, worldOf([theirRoom().withTick(500 + TARGET_REFRESH_INTERVAL).build()], { routes }), {});
        expect(store.get(id)!.target?.seenAt).toBe(500 + TARGET_REFRESH_INTERVAL);
    });

    test('a hand-set meeting point next to the target sets the entrance', () => {
        const { store, id } = setupCampaign({ meetingPoint: { roomName: 'W3N2', x: 25, y: 45 } });
        refreshCampaignTargets(store, worldOf([theirRoom().withTick(500).build()], { routes }), {});
        expect(store.get(id)!.target?.breach?.entrance).toBe('bottom');
    });

    test('ended campaigns are left alone', () => {
        const { store, id } = setupCampaign({ status: 'cancelled', endedAt: 400 });
        refreshCampaignTargets(store, worldOf([theirRoom().withTick(500).build()], { routes }), {});
        expect(store.get(id)!.target).toBeUndefined();
        expect(store.get(id)!.approach).toBeUndefined();
    });
});

describe('needsScout', () => {
    test('never seen, or seen too long ago', () => {
        const { store, id } = setupCampaign();
        expect(needsScout(store.get(id)!, 1000)).toBe(true);
        store.update(id, { target: { seenAt: 1000, objectives: [], towers: [], drainTiles: [] } });
        expect(needsScout(store.get(id)!, 1000 + TARGET_MAX_AGE)).toBe(false);
        expect(needsScout(store.get(id)!, 1001 + TARGET_MAX_AGE)).toBe(true);
    });
});
