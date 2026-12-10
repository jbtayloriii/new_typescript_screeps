import { describe, expect, test } from '@jest/globals';
import { RoomIntel } from 'intel/types';
import { ATTACK_INTEL_MAX_AGE, attackPhase, attackProfile } from './attack_profile';

const NONE = { attack: 0, ranged: 0, work: 0, heal: 0 };
const intel = (overrides: Partial<RoomIntel> = {}): RoomIntel =>
    ({ lastSeen: 1000, sources: [], keeperLairs: 0, hostileCombatCreeps: 0, ...overrides });
const defense = (overrides: Partial<NonNullable<RoomIntel['defense']>> = {}): RoomIntel['defense'] =>
    ({ towers: [], spawns: 1, ramparts: { count: 0 }, threat: NONE, storedEnergy: 0, ...overrides });

describe('attackProfile', () => {
    test('unknown without intel, or with intel older than ATTACK_INTEL_MAX_AGE', () => {
        expect(attackProfile(undefined, 1000)).toBe('unknown');
        expect(attackProfile(intel(), 1000 + ATTACK_INTEL_MAX_AGE + 1)).toBe('unknown');
        expect(attackProfile(intel(), 1000 + ATTACK_INTEL_MAX_AGE)).toBe('undefended');
    });

    test('undefended: no towers with energy and no fighters', () => {
        expect(attackProfile(intel({ defense: defense({ towers: [{ x: 1, y: 1, energy: 5 }] }) }), 1000)).toBe('undefended');
    });

    test('static: towers with energy, no fighters', () => {
        expect(attackProfile(intel({ defense: defense({ towers: [{ x: 1, y: 1, energy: 500 }] }) }), 1000)).toBe('static');
        // A room nobody owns (no defense intel) uses the tower count.
        expect(attackProfile(intel({ hostileTowers: 1 }), 1000)).toBe('static');
    });

    test('defended: fighters seen, or remembered in the threat', () => {
        const towers = [{ x: 1, y: 1, energy: 500 }];
        expect(attackProfile(intel({ defense: defense({ towers, threat: { ...NONE, ranged: 4 } }) }), 1000)).toBe('defended');
        expect(attackProfile(intel({ hostileCombatCreeps: 2 }), 1000)).toBe('defended');
        // Healers and dismantlers alone don't defend the room.
        expect(attackProfile(intel({ hostileCombatCreeps: 1, defense: defense({ threat: { ...NONE, work: 10, heal: 4 } }) }), 1000))
            .toBe('undefended');
    });
});

describe('attackPhase', () => {
    test('scouting until the intel is fresh', () => {
        expect(attackPhase(undefined, 1000)).toBe('scouting');
        expect(attackPhase(intel(), 1000 + ATTACK_INTEL_MAX_AGE + 1)).toBe('scouting');
        expect(attackPhase(intel(), 1000)).toBe('ready');
    });
});
