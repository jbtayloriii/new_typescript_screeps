import { describe, expect, test } from '@jest/globals';
import { isHighwayRoom, isKeeperRoom, isValidRoomName, roomCoords, roomLinearDistance } from './room_names';

describe('room names', () => {
    test('validates and converts to coordinates', () => {
        expect(isValidRoomName('W1N1')).toBe(true);
        expect(isValidRoomName('w1n1')).toBe(false);
        expect(roomCoords('E0S0')).toEqual({ x: 0, y: 0 });
        expect(roomCoords('W0N0')).toEqual({ x: -1, y: -1 });
        expect(roomCoords('nope')).toBeNull();
    });

    test('knows highway and source keeper rooms, on both sides of the W/E and N/S lines', () => {
        expect(['W10S14', 'W13S10', 'E0N7', 'W0N7', 'E20S30'].filter(isHighwayRoom)).toHaveLength(5);
        expect(['W11S14', 'W9N9', 'E1S1', 'bad'].filter(isHighwayRoom)).toEqual([]);
        expect(['W14S16', 'E5N4', 'W6N5'].filter(isKeeperRoom)).toHaveLength(3);
        expect(['W15S15', 'W13S14', 'W10S14', 'bad'].filter(isKeeperRoom)).toEqual([]);
    });

    test('linear distance crosses the W/E and N/S lines', () => {
        expect(roomLinearDistance('W1N1', 'W1N1')).toBe(0);
        expect(roomLinearDistance('W1N1', 'W3N2')).toBe(2);
        expect(roomLinearDistance('W0N0', 'E0S0')).toBe(1);
        expect(roomLinearDistance('W1N1', 'bad')).toBe(Infinity);
    });
});
