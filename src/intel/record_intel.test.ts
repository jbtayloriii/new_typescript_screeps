import { describe, expect, test } from '@jest/globals';
import { DEFENSE_THREAT_MEMORY, INTEL_UPDATE_INTERVAL, isCombatHostile, recordIntel, roomsNeedingIntel } from './record_intel';
import { aRoom, energy } from 'testing/builders/room_snapshot_builder';
import { worldOf } from 'testing/builders/world';

describe('recordIntel', () => {
    test('records sources, controller, keeper lairs and combat hostiles', () => {
        const room = aRoom('W1N2').withTick(500)
            .withRcl(0, { owner: undefined, my: false, reservation: { username: 'them', ticksToEnd: 1000 } })
            .withSource(10, 11)
            .withStructure(STRUCTURE_KEEPER_LAIR, 5, 5, { owner: 'other' })
            .withHostile(30, 30)
            .withHostile(31, 31, { activeParts: { [MOVE]: 1 } })
            .build();

        expect(recordIntel(room, undefined)).toEqual({
            lastSeen: 500,
            sources: [{ id: room.sources[0].id, x: 10, y: 11 }],
            controller: { x: 25, y: 25, level: 0, owner: undefined, reservedBy: 'them', reservationEnd: 1500 },
            keeperLairs: 1,
            invaderCores: 0,
            // Keeper lairs aren't structures an attack has to clear
            hostileStructures: 0,
            hostileTowers: 0,
            loot: 0,
            hostileOwners: ['Invader'],
            hostileCombatCreeps: 1,
            hostilesLastSeen: 500,
        });
    });

    test('records power banks, and forgets them once the room is seen without them', () => {
        const room = aRoom('W10N1').withTick(500).withStructure(STRUCTURE_POWER_BANK, 20, 21, {
            owner: 'other', hits: 2000000, powerBank: { power: 3200, ticksToDecay: 4100, openSpots: 3 },
        }).build();
        const intel = recordIntel(room, undefined);
        expect(intel.powerBanks).toEqual([
            { id: room.structures[0].id, x: 20, y: 21, power: 3200, hits: 2000000, decaysAt: 4600, openSpots: 3 },
        ]);
        expect(intel.hostileStructures).toBe(0);
        expect(recordIntel(aRoom('W10N1').withTick(600).build(), intel)).not.toHaveProperty('powerBanks');
    });

    test('records towers that can fire, and the energy a looter could take', () => {
        const room = aRoom('W1N2')
            .withTower(10, 10, { owner: 'other', energy: 500 })
            .withTower(12, 12, { owner: 'other', energy: 0 })
            .withTower(14, 14, { owner: 'me', energy: 500 })
            .withStructure(STRUCTURE_CONTAINER, 20, 20, { owner: 'none', store: energy(700, 2000) })
            .withRuin(30, 30, 5000)
            // Under their rampart: withdrawing is refused.
            .withRuin(31, 31, 9000).withStructure(STRUCTURE_RAMPART, 31, 31, { owner: 'other' })
            .build();
        expect(recordIntel(room, undefined)).toMatchObject({ hostileTowers: 1, loot: 5700 });
    });

    test('keeps when hostiles were last seen after they leave', () => {
        const quiet = aRoom('W1N2').withTick(900).build();
        const previous = recordIntel(aRoom('W1N2').withTick(500).withHostile(1, 1).build(), undefined);
        expect(recordIntel(quiet, previous)).toMatchObject({ hostileCombatCreeps: 0, hostilesLastSeen: 500, controller: undefined });
    });
});

describe('recordIntel: safe mode', () => {
    test('records when another player\'s safe mode ends', () => {
        const room = aRoom('W1N2').withTick(500).withRcl(2, { my: false, owner: 'them', safeMode: 1200 }).build();
        expect(recordIntel(room, undefined).controller?.safeModeEnd).toBe(1700);
        expect(recordIntel(aRoom('W1N2').withTick(500).withRcl(2, { my: false, owner: 'them' }).build(), undefined).controller?.safeModeEnd)
            .toBeUndefined();
    });

    test('records another player\'s safe mode charges and cooldown, not our own', () => {
        const theirs = aRoom('W1N2').withTick(500).withRcl(5, { my: false, owner: 'them', safeModeAvailable: 2, safeModeCooldown: 300 }).build();
        expect(recordIntel(theirs, undefined).controller).toMatchObject({ safeModeAvailable: 2, safeModeCooldownEnd: 800 });
        const ours = aRoom('W1N2').withTick(500).withRcl(5, { safeModeAvailable: 2 }).build();
        expect(recordIntel(ours, undefined).controller?.safeModeAvailable).toBeUndefined();
    });
});

describe('roomsNeedingIntel', () => {
    test('visible rooms with missing or outdated intel', () => {
        const tick = 1000;
        const world = worldOf([aRoom('A').withTick(tick).build(), aRoom('B').withTick(tick).build(), aRoom('C').withTick(tick).build()]);
        const entry = (lastSeen: number) => ({ lastSeen, sources: [], keeperLairs: 0, hostileCombatCreeps: 0 });
        expect(roomsNeedingIntel(world, { B: entry(tick - INTEL_UPDATE_INTERVAL), C: entry(tick - 1) })).toEqual(['A', 'B']);
    });
});

describe('recordIntel: military fields', () => {
    test('counts Invader cores and attackable hostile structures', () => {
        const room = aRoom('W1N2').withTick(5)
            .withStructure(STRUCTURE_INVADER_CORE, 10, 10, { owner: 'other' })
            .withStructure(STRUCTURE_TOWER, 11, 11, { owner: 'other' })
            .withStructure(STRUCTURE_RAMPART, 12, 12, { owner: 'other' })
            .withStructure(STRUCTURE_ROAD, 13, 13, { owner: 'none' })
            .withHostile(30, 30, { owner: 'someone' })
            .build();
        expect(recordIntel(room, undefined)).toMatchObject({ invaderCores: 1, hostileStructures: 2, hostileOwners: ['someone'] });
    });
});


describe('isCombatHostile', () => {
    const dismantler = { activeParts: { [WORK]: 10, [MOVE]: 10 }, owner: 'them' };
    const miner = { activeParts: { [WORK]: 5, [MOVE]: 1 }, owner: 'them' };
    const worker = { activeParts: { [WORK]: 2, [CARRY]: 2, [MOVE]: 2 }, owner: 'them' };

    test('fighters always count', () => {
        const room = aRoom('W1N2').withRcl(3, { my: false, owner: 'them' }).withHostile(5, 5, { owner: 'them' }).build();
        expect(isCombatHostile(room.hostileCreeps[0], room)).toBe(true);
    });

    test('WORK without CARRY counts outside the owner\'s rooms: a dismantler', () => {
        const room = aRoom('W1N1').withRcl(3).withHostile(5, 5, dismantler).withHostile(6, 6, worker).build();
        expect(room.hostileCreeps.map(h => isCombatHostile(h, room))).toEqual([true, false]);
    });

    test('in rooms its owner owns or reserves, WORK without CARRY is a miner', () => {
        const owned = aRoom('W1N2').withRcl(3, { my: false, owner: 'them' }).withHostile(5, 5, miner).build();
        const reserved = aRoom('W1N3').withRcl(0, { my: false, owner: undefined, reservation: { username: 'them', ticksToEnd: 100 } })
            .withHostile(5, 5, miner).build();
        expect(isCombatHostile(owned.hostileCreeps[0], owned)).toBe(false);
        expect(isCombatHostile(reserved.hostileCreeps[0], reserved)).toBe(false);
    });

    test('dismantlers are recorded as combat creeps, so they hold remotes and defenses', () => {
        const room = aRoom('W1N2').withTick(500).withHostile(5, 5, dismantler).build();
        expect(recordIntel(room, undefined)).toMatchObject({ hostileCombatCreeps: 1, hostileOwners: ['them'], hostilesLastSeen: 500 });
    });
});

describe('recordIntel: defenses of another player\'s room', () => {
    const theirs = () => aRoom('W1N2').withTick(1000).withRcl(6, { my: false, owner: 'them' });

    test('records towers, spawns, ramparts, creep parts and stored energy', () => {
        const room = theirs()
            .withTower(10, 10, { owner: 'other', energy: 800 })
            .withTower(12, 12, { owner: 'other', energy: 0 })
            .withSpawn(20, 20, { owner: 'other' })
            .withStructure(STRUCTURE_RAMPART, 10, 10, { owner: 'other', hits: 300000 })
            .withStructure(STRUCTURE_RAMPART, 12, 12, { owner: 'other', hits: 50000 })
            .withStructure(STRUCTURE_RAMPART, 30, 30, { owner: 'other', hits: 10000 })
            .withStructure(STRUCTURE_STORAGE, 25, 20, { owner: 'other', store: energy(40000, 1000000) })
            .withStructure(STRUCTURE_TERMINAL, 25, 22, { owner: 'other', store: energy(5000, 300000) })
            .withHostile(30, 30, { owner: 'them', activeParts: { [ATTACK]: 5, [MOVE]: 5 } })
            .withHostile(31, 31, { owner: 'them', activeParts: { [HEAL]: 4, [MOVE]: 4 } })
            // Their miner and worker aren't part of the threat.
            .withHostile(32, 32, { owner: 'them', activeParts: { [WORK]: 5, [MOVE]: 1 } })
            .withHostile(33, 33, { owner: 'them', activeParts: { [WORK]: 2, [CARRY]: 2, [MOVE]: 2 } })
            .build();
        expect(recordIntel(room, undefined).defense).toEqual({
            towers: [{ x: 10, y: 10, energy: 800 }, { x: 12, y: 12, energy: 0 }],
            spawns: 1,
            // The spawn has no rampart, so the easiest key structure has none to get through.
            ramparts: { count: 3, minKeyHits: 0 },
            threat: { attack: 5, ranged: 0, work: 0, heal: 4 },
            storedEnergy: 45000,
        });
    });

    test('the weakest rampart over a spawn or tower; none without them', () => {
        const covered = theirs()
            .withTower(10, 10, { owner: 'other' }).withStructure(STRUCTURE_RAMPART, 10, 10, { owner: 'other', hits: 300000 })
            .withSpawn(20, 20, { owner: 'other' }).withStructure(STRUCTURE_RAMPART, 20, 20, { owner: 'other', hits: 70000 })
            .build();
        expect(recordIntel(covered, undefined).defense?.ramparts).toEqual({ count: 2, minKeyHits: 70000 });
        expect(recordIntel(theirs().build(), undefined).defense?.ramparts).toEqual({ count: 0, minKeyHits: undefined });
    });

    test('only in rooms another player owns', () => {
        expect(recordIntel(aRoom('W1N2').withRcl(3).build(), undefined).defense).toBeUndefined();
        expect(recordIntel(aRoom('W1N2').build(), undefined).defense).toBeUndefined();
        const reserved = aRoom('W1N2').withRcl(0, { my: false, owner: undefined, reservation: { username: 'them', ticksToEnd: 100 } }).build();
        expect(recordIntel(reserved, undefined).defense).toBeUndefined();
    });

    test('remembers the strongest threat for DEFENSE_THREAT_MEMORY ticks after hostiles were last seen', () => {
        const fighters = theirs().withTick(1000).withHostile(30, 30, { owner: 'them', activeParts: { [RANGED_ATTACK]: 8, [MOVE]: 8 } }).build();
        const first = recordIntel(fighters, undefined);
        const fewer = aRoom('W1N2').withTick(1100).withRcl(6, { my: false, owner: 'them' })
            .withHostile(30, 30, { owner: 'them', activeParts: { [ATTACK]: 2, [MOVE]: 2 } }).build();
        const second = recordIntel(fewer, first);
        expect(second.defense?.threat).toEqual({ attack: 2, ranged: 8, work: 0, heal: 0 });

        const quiet = (tick: number) => aRoom('W1N2').withTick(tick).withRcl(6, { my: false, owner: 'them' }).build();
        expect(recordIntel(quiet(1100 + DEFENSE_THREAT_MEMORY - 1), second).defense?.threat).toEqual({ attack: 2, ranged: 8, work: 0, heal: 0 });
        expect(recordIntel(quiet(1100 + DEFENSE_THREAT_MEMORY), second).defense?.threat).toEqual({ attack: 0, ranged: 0, work: 0, heal: 0 });
    });
});

describe('isAttackableHostileStructure', () => {
    test('another player\'s controller is not a structure to attack', () => {
        const room = aRoom('W1N2').withTick(5)
            .withStructure(STRUCTURE_CONTROLLER, 25, 25, { owner: 'other' })
            .withSpawn(10, 10, { owner: 'other' })
            .build();
        expect(recordIntel(room, undefined).hostileStructures).toBe(1);
    });
});
