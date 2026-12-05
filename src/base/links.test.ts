import { describe, expect, test } from '@jest/globals';
import { coreLinkHasSurplus, coreLinkWantsEnergy, decideLinkIntents, findLinks, LINK_SEND_MIN, SOURCE_LINK_SEND_MIN } from './links';
import { aRoom, energy, RoomSnapshotBuilder } from 'testing/builders/room_snapshot_builder';

// Controller at 25,25 (aRoom's default); storage at 10,10.
function base(opts: { core?: number, controller?: number, cooldown?: number } = {}): RoomSnapshotBuilder {
    return aRoom().withRcl(5)
        .withStructure(STRUCTURE_STORAGE, 10, 10, { id: 'storage' as Id<Structure>, store: energy(500000, 1000000) })
        .withStructure(STRUCTURE_LINK, 11, 10, { id: 'core' as Id<Structure>, store: energy(opts.core ?? 800, 800), cooldown: opts.cooldown ?? 0 })
        .withStructure(STRUCTURE_LINK, 26, 27, { id: 'ctrl' as Id<Structure>, store: energy(opts.controller ?? 0, 800), cooldown: 0 });
}

describe('findLinks', () => {
    test('the link by the controller, the link by storage, and links by a source', () => {
        const links = findLinks(base().withSource(40, 40)
            .withStructure(STRUCTURE_LINK, 42, 41, { id: 'src' as Id<Structure> })
            .withStructure(STRUCTURE_LINK, 5, 45, { id: 'stray' as Id<Structure> }).build());
        expect(links.core?.id).toBe('core');
        expect(links.controller?.id).toBe('ctrl');
        expect(links.sources.map(l => l.id)).toEqual(['src']);
    });

    test('a link too far from both is neither', () => {
        const links = findLinks(aRoom().withRcl(5).withStructure(STRUCTURE_LINK, 40, 40).build());
        expect(links).toEqual({ core: undefined, controller: undefined, sources: [] });
    });
});

describe('decideLinkIntents', () => {
    test('the core link sends as much as fits to the controller link', () => {
        expect(decideLinkIntents(base({ core: 800, controller: 100 }).build())).toEqual([
            { kind: 'linkTransfer', linkId: 'core', targetId: 'ctrl', amount: 700 },
        ]);
    });

    test(`waits until the controller link has room for ${LINK_SEND_MIN}, and while on cooldown or empty`, () => {
        expect(decideLinkIntents(base({ controller: 800 - LINK_SEND_MIN + 1 }).build())).toEqual([]);
        expect(decideLinkIntents(base({ controller: 800 - LINK_SEND_MIN }).build())).toHaveLength(1);
        expect(decideLinkIntents(base({ cooldown: 3 }).build())).toEqual([]);
        expect(decideLinkIntents(base({ core: 0 }).build())).toEqual([]);
    });

    test('nothing without both links', () => {
        const coreOnly = aRoom().withRcl(5)
            .withStructure(STRUCTURE_STORAGE, 10, 10, { store: energy(500000, 1000000) })
            .withStructure(STRUCTURE_LINK, 11, 10, { store: energy(800, 800) });
        expect(decideLinkIntents(coreOnly.build())).toEqual([]);
    });
});

describe('decideLinkIntents with source links', () => {
    // Source at 40,40 with links at 42,41 and 38,39.
    const withSources = (opts: { a: number, b?: number, controller?: number, core?: number, cooldown?: number }) =>
        base({ controller: opts.controller, core: opts.core ?? 0 }).withSource(40, 40)
            .withStructure(STRUCTURE_LINK, 42, 41, { id: 'a' as Id<Structure>, store: energy(opts.a, 800), cooldown: opts.cooldown ?? 0 })
            .withStructure(STRUCTURE_LINK, 38, 39, { id: 'b' as Id<Structure>, store: energy(opts.b ?? 0, 800), cooldown: 0 })
            .build();

    test('a source link sends to the controller link while it is low, instead of the core link', () => {
        expect(decideLinkIntents(withSources({ a: 800, controller: 0 }))).toEqual([
            { kind: 'linkTransfer', linkId: 'a', targetId: 'ctrl', amount: 800 },
        ]);
    });

    test('else to the core link', () => {
        expect(decideLinkIntents(withSources({ a: 600, controller: 800, core: 100 }))).toEqual([
            { kind: 'linkTransfer', linkId: 'a', targetId: 'core', amount: 600 },
        ]);
    });

    test(`waits until it holds ${SOURCE_LINK_SEND_MIN}, and while on cooldown`, () => {
        expect(decideLinkIntents(withSources({ a: SOURCE_LINK_SEND_MIN - 1, controller: 0 }))).toEqual([]);
        expect(decideLinkIntents(withSources({ a: 800, controller: 0, cooldown: 2 }))).toEqual([]);
    });

    test('two source links share the room left: the fuller one fills the controller link, the other goes to the core', () => {
        expect(decideLinkIntents(withSources({ a: 500, b: 700, controller: 300, core: 0 }))).toEqual([
            { kind: 'linkTransfer', linkId: 'b', targetId: 'ctrl', amount: 500 },
            { kind: 'linkTransfer', linkId: 'a', targetId: 'core', amount: 500 },
        ]);
    });

    test('the core link tops up the controller link with what the source links left room for', () => {
        expect(decideLinkIntents(withSources({ a: 400, controller: 0, core: 800 }))).toEqual([
            { kind: 'linkTransfer', linkId: 'a', targetId: 'ctrl', amount: 400 },
            { kind: 'linkTransfer', linkId: 'core', targetId: 'ctrl', amount: 400 },
        ]);
    });
});

describe('coreLinkHasSurplus', () => {
    test('while it holds energy the controller link does not need', () => {
        expect(coreLinkHasSurplus(findLinks(base({ core: 300, controller: 800 }).build()))).toBe(true);
        expect(coreLinkHasSurplus(findLinks(base({ core: 300, controller: 0 }).build()))).toBe(false);
        expect(coreLinkHasSurplus(findLinks(base({ core: 0, controller: 800 }).build()))).toBe(false);
    });
});

describe('coreLinkWantsEnergy', () => {
    test('not while a source link can refill the controller link', () => {
        const room = base({ core: 0, controller: 0 }).withSource(40, 40)
            .withStructure(STRUCTURE_LINK, 42, 41, { store: energy(SOURCE_LINK_SEND_MIN, 800) }).build();
        expect(coreLinkWantsEnergy(findLinks(room))).toBe(false);
    });

    test('while it has room and the controller link is low', () => {
        expect(coreLinkWantsEnergy(findLinks(base({ core: 0 }).build()))).toBe(true);
        expect(coreLinkWantsEnergy(findLinks(base({ core: 0, controller: 800 - LINK_SEND_MIN + 1 }).build()))).toBe(false);
        expect(coreLinkWantsEnergy(findLinks(base({ core: 800 }).build()))).toBe(false);
        const coreOnly = aRoom().withRcl(5)
            .withStructure(STRUCTURE_STORAGE, 10, 10, { store: energy(500000, 1000000) })
            .withStructure(STRUCTURE_LINK, 11, 10, { store: energy(0, 800) });
        expect(coreLinkWantsEnergy(findLinks(coreOnly.build()))).toBe(false);
    });
});
