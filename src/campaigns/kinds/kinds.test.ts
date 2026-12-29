import { describe, expect, test } from '@jest/globals';
import { aCampaign, aTargetRecord, campaignMemory } from 'testing/builders/campaign';
import { aRoom } from 'testing/builders/room_snapshot_builder';
import { worldOf } from 'testing/builders/world';
import { MyCreepSnapshot, RoomSnapshot } from 'snapshot/types';
import { RALLY_TIMEOUT } from 'military/squad_task';
import { Campaign, NodeRun, PlanNode } from '../types';
import {
    attackStep, AttackState, MAX_STALLED_RETREATS, MIN_FIGHT_TICKS, nextPulled, pullbackPost, walkInTicks,
} from './attack';
import { dismantleStep, dismantleTarget, GUARD_RANGE } from './dismantle';
import { groupStep } from './group';
import { RunContext } from './runtime';
import { scoutStep } from './scout';
import {
    DEFAULT_WINDOW, drainSurvival, IGNORE_AFTER, restPost, starveStep, StarveState, STEP_TICKS,
} from './starve';
import { waitStep } from './wait';

const TICK = 1000;
const ATTACK: PlanNode = { id: 'attack', kind: 'attack', units: ['main'] };
const GROUP: PlanNode = { id: 'group', kind: 'group', units: ['main'] };

function ctx(...rooms: RoomSnapshot[]): RunContext {
    const world = worldOf([aRoom('W1N1').withTick(TICK).build(), ...rooms]);
    return { world, intel: {}, creeps: world.myCreeps };
}

const creepsOf = (c: RunContext): MyCreepSnapshot[] => [...c.creeps];

/** Their room with a rampart in the way at 22,25 (the breach) and a spawn at 25,25. */
function theirRoom() {
    return aRoom('W3N1')
        .withStructure(STRUCTURE_RAMPART, 22, 25, { owner: 'other', hits: 100_000, id: 'ramp' as Id<Structure> })
        .withSpawn(25, 25, { owner: 'other', id: 'spawn1' as Id<Structure> });
}

const withBreach = (): Campaign => aCampaign({
    target: aTargetRecord(TICK, {
        breach: {
            plannedAt: TICK, entrance: 'right', signature: 'x', breakTicks: 80, unreachable: [], paths: [],
            barriers: [{ x: 22, y: 25, hits: 100_000, type: STRUCTURE_RAMPART }],
        },
    }),
});

const formed = (state?: Partial<AttackState>): NodeRun =>
    ({ id: 'attack', startedAt: 900, formed: true, ...(state ? { state: { mode: 'engage', retreats: 0, stalls: 0, ...state } } : {}) });

describe('attack: advance', () => {
    const hurt = (healer = true) => aRoom('W3N1')
        .withMyCreep('m1', 30, 25, { hits: 50, hitsMax: 300, memory: campaignMemory('melee', 'main') })
        .withMyCreep('h1', 31, 25, { hits: 50, hitsMax: 300, memory: campaignMemory(healer ? 'healer' : 'ranged', 'main') })
        .withSpawn(25, 25, { owner: 'other' })
        .build();

    test('waits while forming', () => {
        expect(attackStep.advance(ATTACK, { id: 'attack', startedAt: 900 }, withBreach(), ctx())).toEqual({});
    });

    test('retreats below RETREAT_BELOW, counting a retreat without progress', () => {
        const result = attackStep.advance(ATTACK, formed(), withBreach(), ctx(hurt()));
        expect(result.state).toEqual({
            mode: 'retreat', retreats: 1, stalls: 1, hits: 105_000, strength: 600, pulled: '', why: '17% of the strength it went in with',
        });
    });

    test('a retreat after real damage is progress', () => {
        const result = attackStep.advance(ATTACK, formed({ hits: 200_000, stalls: 2 }), withBreach(), ctx(hurt()));
        expect(result.state).toMatchObject({ mode: 'retreat', stalls: 0 });
    });

    test(`gives up after ${MAX_STALLED_RETREATS} retreats without progress`, () => {
        const result = attackStep.advance(ATTACK, formed({ hits: 105_000, stalls: MAX_STALLED_RETREATS - 1 }), withBreach(), ctx(hurt()));
        expect(result).toEqual({ outcome: 'failed', note: `${MAX_STALLED_RETREATS} retreats without progress` });
    });

    test('without a healer there is nothing to retreat for', () => {
        expect(attackStep.advance(ATTACK, formed(), withBreach(), ctx(hurt(false))).state).toMatchObject({ mode: 'engage' });
    });

    test('goes back in once healed', () => {
        const healed = aRoom('W2N1')
            .withMyCreep('m1', 5, 25, { memory: campaignMemory('melee', 'main') })
            .withMyCreep('h1', 6, 25, { memory: campaignMemory('healer', 'main') })
            .build();
        expect(attackStep.advance(ATTACK, formed({ mode: 'retreat', retreats: 1 }), withBreach(), ctx(healed)).state)
            .toMatchObject({ mode: 'engage', retreats: 1 });
    });

    test('success once the visible target has no objectives', () => {
        expect(attackStep.advance(ATTACK, formed(), withBreach(), ctx(aRoom('W3N1').build()))).toEqual({ outcome: 'success' });
    });
});

describe('attack: tactics', () => {
    const melee = (name: string, x: number, hits = 300, overrides = {}) =>
        [name, x, 25, { hits, hitsMax: 300, memory: campaignMemory('melee', 'main'), ...overrides }] as const;
    const healer = (name: string, x: number, hits = 300) =>
        [name, x, 25, { hits, hitsMax: 300, activeParts: { [HEAL]: 1, [MOVE]: 1 }, memory: campaignMemory('healer', 'main') }] as const;

    test('members lost since the engagement began count as 0 hits', () => {
        // Two full members left of the 2,000 hits that went in: 30%, though the living are at 100%.
        const room = aRoom('W3N1').withSpawn(25, 25, { owner: 'other' })
            .withMyCreep(...melee('m1', 30)).withMyCreep(...healer('h1', 31)).build();
        expect(attackStep.advance(ATTACK, formed({ strength: 2000 }), withBreach(), ctx(room)).state)
            .toMatchObject({ mode: 'retreat', why: '30% of the strength it went in with' });
        expect(attackStep.advance(ATTACK, formed({ strength: 600 }), withBreach(), ctx(room)).state)
            .toMatchObject({ mode: 'engage', strength: 600 });
    });

    test('the strength is recorded when it goes in, and again after each retreat', () => {
        const room = aRoom('W2N1').withMyCreep(...melee('m1', 5)).withMyCreep(...healer('h1', 6)).build();
        expect(attackStep.advance(ATTACK, formed(), withBreach(), ctx(room)).state).toMatchObject({ strength: 600 });
        expect(attackStep.advance(ATTACK, formed({ mode: 'retreat', strength: 2000 }), withBreach(), ctx(room)).state)
            .toMatchObject({ mode: 'engage', strength: 600, pulled: '' });
    });

    test('retreats when a member below 30% has no healer in reach', () => {
        const far = aRoom('W3N1').withSpawn(25, 25, { owner: 'other' })
            .withMyCreep(...melee('m1', 30, 80)).withMyCreep(...healer('h1', 40)).build();
        expect(attackStep.advance(ATTACK, formed(), withBreach(), ctx(far)).state)
            .toMatchObject({ mode: 'retreat', why: 'm1 at 27% with no healer in reach' });
        // With a healer in reach it only pulls back.
        const near = aRoom('W3N1').withSpawn(25, 25, { owner: 'other' })
            .withMyCreep(...melee('m1', 30, 80)).withMyCreep(...healer('h1', 33)).build();
        expect(attackStep.advance(ATTACK, formed(), withBreach(), ctx(near)).state).toMatchObject({ mode: 'engage', pulled: 'm1' });
    });

    test('pulling back: below 50% in the target room, back in at 90%; nobody without a healer', () => {
        const at = (room: string, hits: number) => aRoom(room).withMyCreep(...melee('m1', 30, hits)).withMyCreep(...healer('h1', 31)).build();
        const alive = (room: RoomSnapshot) => room.creepsPresent;
        expect(nextPulled('', alive(at('W3N1', 140)), 'W3N1')).toBe('m1');
        // Hurt outside the target room: nothing to pull back from.
        expect(nextPulled('', alive(at('W2N1', 140)), 'W3N1')).toBe('');
        expect(nextPulled('m1', alive(at('W2N1', 250)), 'W3N1')).toBe('m1');
        expect(nextPulled('m1', alive(at('W2N1', 280)), 'W3N1')).toBe('');
        const alone = aRoom('W3N1').withMyCreep(...melee('m1', 30, 140)).build();
        expect(nextPulled('', alone.creepsPresent, 'W3N1')).toBe('');
    });

    test('after a retreat, units too old to walk in and fight end the node', () => {
        const walk = walkInTicks(withBreach());
        expect(walk).toBe(33);
        const old = aRoom('W2N1')
            .withMyCreep(...melee('m1', 5, 300, { ticksToLive: walk + MIN_FIGHT_TICKS - 1 })).withMyCreep(...healer('h1', 6)).build();
        expect(attackStep.advance(ATTACK, formed({ mode: 'retreat' }), withBreach(), ctx(old))).toEqual({
            outcome: 'failed', note: `too old to go back in (${walk + MIN_FIGHT_TICKS - 1} ticks to live; ${walk} to walk in + ${MIN_FIGHT_TICKS} to fight)`,
        });
    });

    test('pulled back members go across the border from the entrance; a medic goes with them', () => {
        expect(pullbackPost(withBreach())).toEqual({ x: 2, y: 25, roomName: 'W2N1' });
        const c = ctx(theirRoom()
            .withMyCreep(...melee('m1', 23, 120))
            .withMyCreep('m2', 23, 26, { memory: campaignMemory('melee', 'main') })
            .withMyCreep(...healer('h1', 24))
            .withMyCreep(...healer('h2', 24, 300))
            .build());
        const intents = attackStep.decide(ATTACK, formed({ pulled: 'm1' }), withBreach(), creepsOf(c), c);
        const post = { x: 2, y: 25, roomName: 'W2N1' };
        expect(intents).toContainEqual({ kind: 'move', creepName: 'm1', target: post, range: 1 });
        // h1 (first by name) is the medic: it heals m1 on the way out. h2 stays with the fight.
        expect(intents).toContainEqual({ kind: 'heal', creepName: 'h1', targetId: c.creeps.find(cr => cr.name === 'm1')!.id });
        expect(intents).toContainEqual({ kind: 'move', creepName: 'h1', target: post, range: 1 });
        expect(intents.filter(i => 'creepName' in i && i.creepName === 'h2' && i.kind === 'move' && 'target' in i && i.target === post)).toEqual([]);
        expect(intents).toContainEqual({ kind: 'attack', creepName: 'm2', targetId: 'ramp' });
    });

    test('a pulled back healer heals the others itself: no medic', () => {
        const c = ctx(theirRoom()
            .withMyCreep(...melee('m1', 23, 120))
            .withMyCreep(...healer('h1', 24, 100))
            .withMyCreep(...healer('h2', 25))
            .build());
        const intents = attackStep.decide(ATTACK, formed({ pulled: 'h1,m1' }), withBreach(), creepsOf(c), c);
        expect(intents).toContainEqual({ kind: 'heal', creepName: 'h1', targetId: c.creeps.find(cr => cr.name === 'h1')!.id });
        expect(intents.some(i => 'creepName' in i && i.creepName === 'h2' && i.kind === 'move' && 'target' in i
            && (i.target as { roomName: string }).roomName === 'W2N1')).toBe(false);
    });
});

describe('attack: decide', () => {
    test('in the target room: hostile creeps nearby first, then the breach in order (dismantlers only structures)', () => {
        const c = ctx(theirRoom()
            .withMyCreep('m1', 23, 25, { memory: campaignMemory('melee', 'main') })
            .withMyCreep('d1', 23, 24, { memory: campaignMemory('dismantler', 'main') })
            .withHostile(25, 27, { id: 'enemy' as Id<Creep> })
            .build());
        const intents = attackStep.decide(ATTACK, formed(), withBreach(), creepsOf(c), c);
        expect(intents).toContainEqual({ kind: 'move', creepName: 'm1', target: expect.objectContaining({ x: 25, y: 27 }), range: 1 });
        expect(intents).toContainEqual({ kind: 'dismantle', creepName: 'd1', targetId: 'ramp' });
    });

    test('hostile creeps further off are left alone (they may be behind the walls): the breach', () => {
        // In W12S12 the fighters chased workers inside the walls, and the pathfinder took them back out of the room.
        const c = ctx(theirRoom()
            .withMyCreep('m1', 23, 25, { memory: campaignMemory('melee', 'main') })
            .withHostile(30, 30, { id: 'worker' as Id<Creep> })
            .build());
        expect(attackStep.decide(ATTACK, formed(), withBreach(), creepsOf(c), c)).toEqual([{ kind: 'attack', creepName: 'm1', targetId: 'ramp' }]);
    });

    test('once the breach is down, the objectives', () => {
        const c = ctx(aRoom('W3N1')
            .withSpawn(25, 25, { owner: 'other', id: 'spawn1' as Id<Structure> })
            .withMyCreep('m1', 24, 25, { memory: campaignMemory('melee', 'main') })
            .build());
        expect(attackStep.decide(ATTACK, formed(), withBreach(), creepsOf(c), c))
            .toContainEqual({ kind: 'attack', creepName: 'm1', targetId: 'spawn1' });
    });

    test('on the way: the leader heads for the breach, the others follow it', () => {
        const c = ctx(aRoom('W2N1')
            .withMyCreep('m1', 5, 25, { memory: campaignMemory('melee', 'main') })
            .withMyCreep('h1', 6, 25, { memory: campaignMemory('healer', 'main') })
            .build());
        const intents = attackStep.decide(ATTACK, formed(), withBreach(), creepsOf(c), c);
        expect(intents).toEqual([
            { kind: 'move', creepName: 'm1', target: { x: 22, y: 25, roomName: 'W3N1' }, range: 1 },
        ]);
    });

    test('the leader waits for stragglers, counting range across the border', () => {
        const waiting = ctx(aRoom('W2N1')
            .withMyCreep('m1', 5, 25, { memory: campaignMemory('melee', 'main') })
            .withMyCreep('h1', 20, 25, { memory: campaignMemory('healer', 'main') })
            .build());
        expect(attackStep.decide(ATTACK, formed(), withBreach(), creepsOf(waiting), waiting).filter(i => 'creepName' in i && i.creepName === 'm1')).toEqual([]);
        // W2N1's top edge meets W2N2's bottom edge: 25,1 and 25,48 are 2 apart.
        const close = ctx(
            aRoom('W2N1').withMyCreep('m1', 25, 1, { memory: campaignMemory('melee', 'main') }).build(),
            aRoom('W2N2').withMyCreep('m2', 25, 48, { memory: campaignMemory('melee', 'main') }).build(),
        );
        expect(attackStep.decide(ATTACK, formed(), withBreach(), creepsOf(close), close))
            .toContainEqual({ kind: 'move', creepName: 'm1', target: { x: 22, y: 25, roomName: 'W3N1' }, range: 1 });
    });

    test('members already in the target room are ahead, not stragglers: the leader goes in after them', () => {
        // In W12S12 the leader waited at W11S12 1,11 while the others fought and died.
        const c = ctx(
            aRoom('W2N1').withMyCreep('m1', 3, 25, { memory: campaignMemory('melee', 'main') }).build(),
            aRoom('W3N1').withMyCreep('m2', 40, 25, { memory: campaignMemory('melee', 'main') }).build(),
        );
        expect(attackStep.decide(ATTACK, formed(), withBreach(), creepsOf(c), c))
            .toContainEqual({ kind: 'move', creepName: 'm1', target: { x: 22, y: 25, roomName: 'W3N1' }, range: 1 });
    });

    test('retreating, or still forming: hold at the meeting point', () => {
        const c = ctx(aRoom('W3N1').withMyCreep('m1', 24, 25, { memory: campaignMemory('melee', 'main') }).build());
        const back = { kind: 'move', creepName: 'm1', target: { x: 5, y: 25, roomName: 'W2N1' }, range: 3 };
        expect(attackStep.decide(ATTACK, formed({ mode: 'retreat' }), withBreach(), creepsOf(c), c)).toEqual([back]);
        expect(attackStep.decide(ATTACK, { id: 'attack', startedAt: 900 }, withBreach(), creepsOf(c), c)).toEqual([back]);
    });
});

describe('dismantle', () => {
    const DISMANTLE: PlanNode = { id: 'dismantle', kind: 'dismantle', units: ['main'] };
    const siege = (c: Campaign = aCampaign()): Campaign => ({ ...c, units: { main: { dismantler: 2, melee: 1, healer: 1 } } });

    test('targets: the breach first; then by tier, fewest effective hits (a rampart counts, and goes first)', () => {
        const room = aRoom('W3N1')
            .withStructure(STRUCTURE_RAMPART, 22, 25, { owner: 'other', hits: 100_000, id: 'ramp' as Id<Structure> })
            .withSpawn(10, 10, { owner: 'other', hits: 5000, id: 'near' as Id<Structure> })
            .withStructure(STRUCTURE_RAMPART, 10, 10, { owner: 'other', hits: 300_000, id: 'cover' as Id<Structure> })
            .withSpawn(40, 40, { owner: 'other', hits: 5000, id: 'far' as Id<Structure> })
            .build();
        const pos = { x: 12, y: 12, roomName: 'W3N1' };
        expect(dismantleTarget(pos, room, withBreach())?.id).toBe('ramp');
        // The near spawn has a 300k rampart on it; the far one is bare.
        expect(dismantleTarget(pos, room, aCampaign())?.id).toBe('far');
        const covered = aRoom('W3N1')
            .withSpawn(10, 10, { owner: 'other', id: 'near' as Id<Structure> })
            .withStructure(STRUCTURE_RAMPART, 10, 10, { owner: 'other', hits: 300_000, id: 'cover' as Id<Structure> })
            .build();
        expect(dismantleTarget(pos, covered, aCampaign())?.id).toBe('cover');
    });

    test('fails once its dismantlers are gone, even with the guard alive', () => {
        const guardOnly = aRoom('W3N1').withSpawn(25, 25, { owner: 'other' })
            .withMyCreep('m1', 30, 25, { memory: campaignMemory('melee', 'main') }).build();
        const run = { id: 'dismantle', startedAt: 900, formed: true };
        expect(dismantleStep.advance(DISMANTLE, run, siege(), ctx(guardOnly))).toEqual({ outcome: 'failed', note: 'dismantlers lost' });
        // Units planned without dismantlers only fail once they're all gone.
        expect(dismantleStep.advance(DISMANTLE, run, aCampaign(), ctx(guardOnly)).outcome).toBeUndefined();
    });

    test('dismantlers share one target; the guard takes creeps near them, else helps; healers follow the lead dismantler', () => {
        const room = (hostileAt: number) => theirRoom()
            .withMyCreep('d1', 23, 25, { memory: campaignMemory('dismantler', 'main') })
            .withMyCreep('d2', 23, 26, { memory: campaignMemory('dismantler', 'main') })
            .withMyCreep('m1', 22, 26, { memory: campaignMemory('melee', 'main') })
            .withMyCreep('h1', 30, 30, { memory: campaignMemory('healer', 'main') })
            .withHostile(23 + hostileAt, 20, { id: 'enemy' as Id<Creep> })
            .build();
        const run = { id: 'dismantle', startedAt: 900, formed: true };
        const near = ctx(room(0));
        const intents = dismantleStep.decide(DISMANTLE, run, siege(withBreach()), creepsOf(near), near);
        expect(intents).toContainEqual({ kind: 'dismantle', creepName: 'd1', targetId: 'ramp' });
        expect(intents).toContainEqual({ kind: 'dismantle', creepName: 'd2', targetId: 'ramp' });
        expect(intents).toContainEqual({ kind: 'move', creepName: 'm1', target: expect.objectContaining({ x: 23, y: 20 }), range: 1 });
        expect(intents).toContainEqual({ kind: 'move', creepName: 'h1', target: expect.objectContaining({ x: 23, y: 25 }), range: 2 });

        const far = ctx(room(GUARD_RANGE + 10));
        expect(dismantleStep.decide(DISMANTLE, run, siege(withBreach()), creepsOf(far), far))
            .toContainEqual({ kind: 'attack', creepName: 'm1', targetId: 'ramp' });
    });
});

describe('starve', () => {
    const STARVE: PlanNode = { id: 'drain', kind: 'starve', units: ['bait'] };
    const drain = (towers = [{ x: 25, y: 25, energy: 1000 }]): Campaign => ({
        ...aCampaign({ target: aTargetRecord(TICK, { towers, drainTiles: [{ x: 1, y: 20 }, { x: 1, y: 22 }] }) }),
        units: { bait: { healer: 2 } },
    });
    const bait = (name: string, x: number, hits = 300, room = 'W3N1') => ({ name, x, hits, room });
    /** The target room with a tower (energy given), the bait creeps in it or outside it (W4N1). */
    function scene(towerEnergy: number[], creeps: ReturnType<typeof bait>[]) {
        const inside = aRoom('W3N1');
        towerEnergy.forEach((energy, i) => inside.withTower(25 + i, 25, { owner: 'other', energy }));
        const outside = aRoom('W4N1');
        for (const cr of creeps) {
            (cr.room === 'W3N1' ? inside : outside).withMyCreep(cr.name, cr.x, 20, {
                hits: cr.hits, hitsMax: 300, activeParts: { [HEAL]: 1, [MOVE]: 1 }, memory: campaignMemory('healer', 'bait'),
            });
        }
        return ctx(inside.build(), outside.build());
    }
    const run = (state?: Partial<StarveState>): NodeRun =>
        ({ id: 'drain', startedAt: 900, formed: true, ...(state ? { state: { resting: '', exposed: 0, fired: false, ...state } } : {}) });

    test('waits while forming; fails once its creeps are gone', () => {
        expect(starveStep.advance(STARVE, { id: 'drain', startedAt: 900 }, drain(), scene([1000], []))).toEqual({});
        expect(starveStep.advance(STARVE, run(), drain(), scene([1000], []))).toEqual({ outcome: 'failed', note: 'units lost' });
    });

    test('tracks the towers\' energy, and a shot once it falls', () => {
        const c = scene([600, 400], [bait('h1', 1)]);
        expect(starveStep.advance(STARVE, run(), drain(), c).state).toEqual(
            { resting: '', exposed: 1, fired: false, start: 1000, last: 1000, best: 1000, bestAt: TICK });
        expect(starveStep.advance(STARVE, run({ start: 1200, last: 1010, best: 1010, bestAt: 900, exposed: 5 }), drain(), c).state).toEqual(
            { resting: '', exposed: 6, fired: true, start: 1200, last: 1000, best: 1000, bestAt: TICK });
    });

    test('success once every tower is under emptyBelow, or there are none', () => {
        expect(starveStep.advance(STARVE, run(), drain(), scene([90, 40], [bait('h1', 1)])))
            .toMatchObject({ outcome: 'success', note: 'towers at 130' });
        expect(starveStep.advance({ ...STARVE, params: { emptyBelow: 30 } }, run(), drain(), scene([90, 40], [bait('h1', 1)])).outcome)
            .toBeUndefined();
        expect(starveStep.advance(STARVE, run(), drain(), scene([], [bait('h1', 1)]))).toEqual({ outcome: 'success', note: 'no towers' });
    });

    test(`ignored after ${IGNORE_AFTER} ticks in the room without a shot; stalled without a new low for the window`, () => {
        const c = scene([1000], [bait('h1', 1)]);
        expect(starveStep.advance(STARVE, run({ exposed: IGNORE_AFTER - 1, last: 1000, best: 1000, bestAt: 960 }), drain(), c))
            .toMatchObject({ outcome: 'ignored' });
        const stuck = run({ exposed: 400, fired: true, last: 1000, best: 700, bestAt: TICK - DEFAULT_WINDOW });
        expect(starveStep.advance(STARVE, stuck, drain(), c))
            .toMatchObject({ outcome: 'stalled', note: `towers at 1000, lowest 700 ${DEFAULT_WINDOW} ticks ago` });
        expect(starveStep.advance(STARVE, { ...stuck, state: { ...stuck.state, bestAt: TICK - 10 } }, drain(), c).outcome).toBeUndefined();
    });

    test('the dance: hurt in the room steps out, and goes back once healed', () => {
        const c = scene([1000], [bait('in', 1, 140), bait('out', 48, 240, 'W4N1'), bait('done', 48, 280, 'W4N1')]);
        expect(starveStep.advance(STARVE, run({ resting: 'out,done' }), drain(), c).state?.resting).toBe('in,out');
    });

    test('decide: posts on the drain tiles, resting across the border; healers heal in place', () => {
        const c = scene([1000], [bait('a', 3, 200), bait('b', 5, 300), bait('c', 48, 250, 'W4N1')]);
        const intents = starveStep.decide(STARVE, run({ resting: 'c' }), drain(), creepsOf(c), c);
        expect(intents).toEqual(expect.arrayContaining([
            { kind: 'heal', creepName: 'a', targetId: expect.anything() },
            { kind: 'move', creepName: 'a', target: { x: 1, y: 20, roomName: 'W3N1' }, range: 0 },
            { kind: 'rangedHeal', creepName: 'b', targetId: expect.anything() },
            { kind: 'move', creepName: 'b', target: { x: 1, y: 22, roomName: 'W3N1' }, range: 0 },
            { kind: 'heal', creepName: 'c', targetId: expect.anything() },
        ]));
        // c is resting at its post across the border already: no move.
        expect(restPost({ x: 1, y: 20, roomName: 'W3N1' })).toEqual({ x: 48, y: 20, roomName: 'W4N1' });
        expect(intents.filter(i => 'creepName' in i && i.creepName === 'c')).toHaveLength(1);
    });

    test(`check: can a healer last ${STEP_TICKS} ticks on the best drain tile?`, () => {
        const body = (heal: number) => () => [...Array<BodyPartConstant>(heal).fill(HEAL), ...Array<BodyPartConstant>(heal).fill(MOVE)];
        // One tower at range 24 from (1,20) and (1,22): the 150 minimum.
        expect(drainSurvival(drain(), STARVE, body(5))).toEqual({ line: 'drain: 1 armed tower do 150/tick at the best drain tile; a healer heals 60 and has 1000 hits: it lasts ~11 ticks' });
        const three = drain([{ x: 3, y: 20, energy: 1000 }, { x: 3, y: 21, energy: 1000 }, { x: 3, y: 22, energy: 1000 }]);
        expect(drainSurvival(three, STARVE, body(1)).problem).toBe('drain: a healer dies within 1 ticks on the drain tile (1800 damage a tick, 12 healing, 200 hits)');
        expect(drainSurvival(drain([]), STARVE, body(1)).line).toContain('it outheals them');
        expect(drainSurvival({ ...drain(), target: undefined }, STARVE, body(1))).toEqual({ line: 'drain: tower damage not known until the target is scouted' });
    });
});

describe('group', () => {
    const waited = CREEP_LIFE_TIME - RALLY_TIMEOUT - 1;

    test('with a quorum, part of it goes on once one has waited RALLY_TIMEOUT', () => {
        const c = aCampaign({ units: { main: { melee: 2 } } });
        const one = ctx(aRoom('W2N1').withMyCreep('m1', 5, 25, { ticksToLive: waited, memory: campaignMemory('melee', 'main') }).build());
        expect(groupStep.advance(GROUP, { id: 'group', startedAt: 0 }, c, one)).toEqual({ outcome: 'success', note: `1 of 2 gathered, waited ${RALLY_TIMEOUT} ticks` });
        const everyone = { ...GROUP, params: { quorum: 1 } };
        expect(groupStep.advance(everyone, { id: 'group', startedAt: 0 }, c, one)).toEqual({});
    });

    test('fails without a meeting point', () => {
        const c = aCampaign({ meetingPoint: undefined });
        expect(groupStep.advance(GROUP, { id: 'group', startedAt: 0 }, c, ctx())).toEqual({ outcome: 'failed', note: 'no meeting point' });
    });

    test('creeps go to the meeting point, and fight back on the way', () => {
        const c = ctx(aRoom('W1N1')
            .withMyCreep('m1', 20, 20, { memory: campaignMemory('melee', 'main') })
            .withHostile(21, 21, { id: 'enemy' as Id<Creep> })
            .build());
        expect(groupStep.decide(GROUP, { id: 'group', startedAt: 0 }, aCampaign(), creepsOf(c), c)).toEqual([
            { kind: 'attack', creepName: 'm1', targetId: 'enemy' },
            { kind: 'move', creepName: 'm1', target: { x: 5, y: 25, roomName: 'W2N1' }, range: 3 },
        ]);
    });
});

describe('wait', () => {
    const node = (params: PlanNode['params']): PlanNode => ({ id: 'w', kind: 'wait', units: [], params });

    test('every condition set must hold', () => {
        const run = { id: 'w', startedAt: TICK - 10 };
        expect(waitStep.advance(node({ ticks: 10 }), run, aCampaign(), ctx())).toEqual({ outcome: 'success' });
        expect(waitStep.advance(node({ ticks: 11 }), run, aCampaign(), ctx())).toEqual({});
        expect(waitStep.advance(node({ ticks: 10, untilTick: TICK + 1 }), run, aCampaign(), ctx())).toEqual({});
        const safe = aRoom('W3N1').withRcl(5, { my: false, owner: 'them', safeMode: 100 }).build();
        expect(waitStep.advance(node({ untilSafeModeEnds: true }), run, aCampaign(), ctx(safe))).toEqual({});
        expect(waitStep.advance(node({ untilSafeModeEnds: true }), run, aCampaign(), ctx())).toEqual({ outcome: 'success' });
    });
});

describe('scout', () => {
    const node: PlanNode = { id: 'scout', kind: 'scout', units: [] };

    test('fails with no route; otherwise waits for a fresh target record', () => {
        const noRoute = aCampaign({ approach: { plannedAt: 1, from: 'W1N1', route: [] } });
        expect(scoutStep.advance(node, { id: 'scout', startedAt: 0 }, noRoute, ctx())).toEqual({ outcome: 'failed', note: 'no route from W1N1' });
        expect(scoutStep.advance(node, { id: 'scout', startedAt: 0 }, aCampaign(), ctx())).toEqual({});
    });

    test('its scouts go to the target room', () => {
        const c = ctx(aRoom('W1N1').withMyCreep('s1', 10, 10, { memory: campaignMemory('scout', undefined) }).build());
        expect(scoutStep.decide(node, { id: 'scout', startedAt: 0 }, aCampaign(), creepsOf(c), c))
            .toEqual([{ kind: 'move', creepName: 's1', target: { x: 25, y: 25, roomName: 'W3N1' }, range: 20 }]);
    });
});
