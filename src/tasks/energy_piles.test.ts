import { describe, expect, test } from '@jest/globals';
import { findPiles, lootableEnergy } from './energy_piles';
import { aRoom, energy } from 'testing/builders/room_snapshot_builder';

describe('findPiles', () => {
    test('groups a tile\'s parts, taking from the drop, tombstone and ruin before the container', () => {
        const room = aRoom()
            .withStructure(STRUCTURE_CONTAINER, 11, 11, { owner: 'none', store: energy(500, 2000) })
            .withRuin(11, 11, 300).withTombstone(11, 11, 200).withDrop(11, 11, 100)
            .build();
        const [pile] = findPiles(room);
        expect(pile.amount).toBe(1100);
        expect(pile.parts.map(p => p.kind)).toEqual(['drop', 'tombstone', 'ruin', 'container']);
        // Remembered by the part that lasts longest.
        expect(pile.id).toBe(room.structures[0].id);
    });

    test('under another player\'s rampart, only dropped energy counts', () => {
        const room = aRoom()
            .withStructure(STRUCTURE_RAMPART, 20, 20, { owner: 'other' })
            .withStructure(STRUCTURE_CONTAINER, 20, 20, { owner: 'none', store: energy(1000, 2000) })
            .withDrop(20, 20, 80)
            .withStructure(STRUCTURE_RAMPART, 30, 30, { owner: 'me' })
            .withRuin(30, 30, 400)
            .build();
        expect(findPiles(room).map(p => [p.pos.x, p.amount])).toEqual([[20, 80], [30, 400]]);
    });

    test('skips the controller container unless asked', () => {
        const room = aRoom().withRcl(3).withStructure(STRUCTURE_CONTAINER, 24, 24, { owner: 'none', store: energy(900, 2000) }).build();
        expect(findPiles(room)).toEqual([]);
        expect(findPiles(room, { includeControllerContainer: true })).toHaveLength(1);
        expect(lootableEnergy(room)).toBe(900);
    });
});
