import { describe, expect, test } from '@jest/globals';
import { hostileSafeModeEnd } from './safe_mode';
import { aRoom } from 'testing/builders/room_snapshot_builder';
import { worldOf } from 'testing/builders/world';
import { RoomIntel } from 'intel/types';

const intel = (safeModeEnd: number | undefined, owner = 'them'): RoomIntel => ({
    lastSeen: 1, sources: [], keeperLairs: 0, hostileCombatCreeps: 0,
    controller: { x: 25, y: 25, level: 2, owner, safeModeEnd },
});
const home = aRoom('W1N1').withTick(1000).build();

describe('hostileSafeModeEnd', () => {
    test('a visible room: from its controller, ignoring our own safe mode', () => {
        const target = aRoom('W2N1').withTick(1000).withRcl(2, { my: false, owner: 'them', safeMode: 500 }).build();
        expect(hostileSafeModeEnd('W2N1', worldOf([home, target]), {})).toBe(1500);
        const ours = aRoom('W2N1').withTick(1000).withRcl(2, { safeMode: 500 }).build();
        expect(hostileSafeModeEnd('W2N1', worldOf([home, ours]), {})).toBeUndefined();
    });

    test('a visible room without safe mode overrides older intel', () => {
        const target = aRoom('W2N1').withTick(1000).withRcl(2, { my: false, owner: 'them' }).build();
        expect(hostileSafeModeEnd('W2N1', worldOf([home, target]), { W2N1: intel(5000) })).toBeUndefined();
    });

    test('without vision: from intel, until it has ended', () => {
        expect(hostileSafeModeEnd('W2N1', worldOf([home]), { W2N1: intel(5000) })).toBe(5000);

        // Safe mode has just ended on tick 1000
        expect(hostileSafeModeEnd('W2N1', worldOf([home]), { W2N1: intel(1000) })).toBeUndefined();
        expect(hostileSafeModeEnd('W2N1', worldOf([home]), { W2N1: intel(5000, 'me') })).toBeUndefined();
        expect(hostileSafeModeEnd('W2N1', worldOf([home]), {})).toBeUndefined();
    });
});
