import { describe, expect, test } from '@jest/globals';
import { aCampaign, aTargetRecord, campaignMemory } from 'testing/builders/campaign';
import { aRoom } from 'testing/builders/room_snapshot_builder';
import { worldOf } from 'testing/builders/world';
import { RoomIntel } from 'intel/types';
import { RoomSnapshot } from 'snapshot/types';
import {
    DANCE_FACTOR, dryRun, estimateNode, forecastCampaign, formatTimeline, GROUP_TICKS, intelChecks, MAX_SPAWN_AHEAD,
    MIN_TTL_AT_START, Power, STALL_STORED, towerCheck, unitPower,
} from './forecast';
import { CampaignBase, TICKS_PER_ROOM } from './spawning';
import { Campaign, PlanNode } from './types';

const TICK = 5000;
/** 1,500 energy: a dismantler is 10 WORK + 10 MOVE (500 a tick on structures, 2,000 hits, 1,500 energy, 60 spawn ticks). */
const ENERGY = 1500;
const input = { tick: TICK, energy: ENERGY, intel: {} };
const node = (id: string, kind: PlanNode['kind'], units: string[] = [], extra: Partial<PlanNode> = {}): PlanNode => ({ id, kind, units, ...extra });
const base = (roomName: RoomName, overrides: Partial<CampaignBase> = {}): CampaignBase =>
    ({ roomName, energyCapacity: ENERGY, storageEnergy: 100_000, underAttack: false, spawnBusy: [0], ...overrides });
const forecastInput = (rooms: RoomSnapshot[] = [], intel: Record<string, RoomIntel> = {}) =>
    ({ world: worldOf([aRoom('W1N1').withTick(TICK).build(), ...rooms]), intel, bases: [base('W1N1')] });

/** A target record with one 100k barrier and the default 5k spawn left. */
const breached = (towers: { x: number; y: number; energy: number }[] = []) => aTargetRecord(TICK, {
    towers,
    breach: {
        plannedAt: TICK, entrance: 'left', signature: 'x', breakTicks: 80, unreachable: [], paths: [],
        barriers: [{ x: 22, y: 25, hits: 100_000, type: STRUCTURE_RAMPART }],
    },
});

describe('unitPower', () => {
    test('from the fixed bodies, times the creeps of each role', () => {
        expect(unitPower({ dismantler: 2 }, ENERGY)).toEqual({ creeps: 2, cost: 3000, spawnTicks: 120, hits: 4000, weakest: 2000, heal: 0, breaks: 1000, work: 20 });
        expect(unitPower({ healer: 1 }, 200)).toBeUndefined();
    });
});

describe('estimateNode', () => {
    test('scout: the trip there, unless the target was seen lately', () => {
        expect(estimateNode(node('s', 'scout'), aCampaign(), input).ticks).toBe(2 * TICKS_PER_ROOM);
        expect(estimateNode(node('s', 'scout'), aCampaign({ target: aTargetRecord(TICK) }), input)).toEqual({ ticks: 0, notes: ['target seen lately'] });
    });

    test('group and wait', () => {
        expect(estimateNode(node('g', 'group', ['main']), aCampaign(), input).ticks).toBe(GROUP_TICKS);
        const spawning = { id: 'g', startedAt: TICK - 10, spawns: { plannedAt: TICK - 10, readyAt: TICK + 100, slots: [] } };
        expect(estimateNode(node('g', 'group', ['main']), aCampaign(), input, spawning).ticks).toBe(100 + GROUP_TICKS);
        expect(estimateNode(node('w', 'wait', [], { params: { ticks: 300, untilTick: TICK + 50 } }), aCampaign(), input).ticks).toBe(300);
        expect(estimateNode(node('w', 'wait', [], { params: { ticks: 300 } }), aCampaign(), input, { id: 'w', startedAt: TICK - 280 }).ticks).toBe(20);
    });

    test('attack and dismantle: the walk in, then what\'s left to break at the units\' power', () => {
        const c = aCampaign({ units: { main: { dismantler: 2 } }, target: breached() });
        // 105k hits at 1,000 a tick.
        expect(estimateNode(node('d', 'dismantle', ['main']), c, input).ticks).toBe(TICKS_PER_ROOM + 105);
        expect(estimateNode(node('d', 'dismantle', ['main']), c, input, { id: 'd', startedAt: TICK - 200 }).ticks).toBe(105);
        expect(estimateNode(node('d', 'dismantle', ['main']), aCampaign({ units: { main: { healer: 1 } }, target: breached() }), input).ticks).toBe(Infinity);
        expect(estimateNode(node('d', 'dismantle', ['main']), aCampaign(), input).notes).toEqual(['no target record yet: breaking time unknown']);
        // The timeout caps it.
        expect(estimateNode(node('d', 'dismantle', ['main'], { timeout: 60 }), c, input).ticks).toBe(60);
    });

    test('starve: the fullest tower\'s shots, stretched by the dance; a full storage may stall it', () => {
        const c = aCampaign({ target: aTargetRecord(TICK, { towers: [{ x: 1, y: 1, energy: 600 }, { x: 2, y: 2, energy: 1000 }] }) });
        const intel = { W3N1: { defense: { storedEnergy: STALL_STORED } } } as unknown as Record<string, RoomIntel>;
        expect(estimateNode(node('s', 'starve', ['bait']), c, { ...input, intel }))
            .toEqual({ ticks: 100 * DANCE_FACTOR, notes: ['storage 10k: may stall'] });
    });
});

describe('dryRun', () => {
    const plan = (nodes: PlanNode[]) => ({ start: nodes[0].id, nodes });

    test('units spawn ahead of the node that first needs them, and the node waits for late ones', () => {
        const c = aCampaign({
            target: aTargetRecord(TICK, { towers: [{ x: 1, y: 1, energy: 400 }] }),
            units: { bait: { healer: 1 }, main: { dismantler: 1 } },
            plan: plan([node('drain', 'starve', ['bait']), node('group', 'group', ['main', 'bait']), node('go', 'dismantle', ['main'])]),
        });
        const { entries, warnings } = dryRun(c, forecastInput(), ENERGY);
        // bait: a 1,500-energy healer (5 HEAL + 5 MOVE, 30 spawn ticks) from W1N1, 50 ticks away: ready at 80.
        // drain: 400 / 10 × 1.5 = 60 ticks. main (60 spawn ticks + 50 travel = 110) starts 110 before 140: at 30.
        expect(entries.map(e => [e.node, e.start, e.end, e.spawns])).toEqual([
            ['drain', 80, 140, [{ units: 'bait', from: 0, to: 80 }]],
            ['group', 140, 140 + GROUP_TICKS, [{ units: 'main', from: 30, to: 140 }]],
            // The 5k spawn at 500 a tick: 10 ticks after the walk in.
            ['go', 165, 165 + TICKS_PER_ROOM + 10, []],
        ]);
        expect(entries[2].oldest).toEqual({ unit: 'main', ttl: CREEP_LIFE_TIME - (165 - 90) });
        expect(warnings).toEqual([]);
        expect(formatTimeline(entries)).toBe('timeline: drain 80–140 (bait spawns 0–80, bait oldest ~1.4k to live) · '
            + 'group 140–165 (main spawns 30–140, bait oldest ~1.4k to live) · go 165–225 (main oldest ~1.4k to live)');
    });

    test(`spawning ahead is capped at ${MAX_SPAWN_AHEAD} ticks; old units and nodes that can't end are flagged`, () => {
        const c = aCampaign({
            target: breached(),
            units: { main: { healer: 1 } },
            plan: plan([node('group', 'group', ['main']), node('w', 'wait', [], { params: { ticks: 1400 } }), node('go', 'attack', ['main'])]),
        });
        const { entries, warnings } = dryRun(c, forecastInput(), ENERGY);
        expect(entries.map(e => e.node)).toEqual(['group', 'w', 'go']);
        expect(entries[2].end).toBe(Infinity);
        expect(warnings).toEqual([
            `go: main's oldest creep has ~${CREEP_LIFE_TIME - (1505 - 30)} ticks to live when it starts (~1505 ticks in)`,
            'go: its units can\'t break anything',
        ]);
        expect(MIN_TTL_AT_START).toBeGreaterThan(CREEP_LIFE_TIME - (1505 - 30));
        expect(formatTimeline(entries)).toContain('go 1.5k–?');
    });

    test('survivors count, with the life they have left', () => {
        const c = aCampaign({ units: { main: { melee: 1 } }, plan: plan([node('group', 'group', ['main'])]) });
        const left = aRoom('W1N1').withTick(TICK)
            .withMyCreep('m1', 10, 10, { ticksToLive: 400, memory: campaignMemory('melee', 'main') }).build();
        const { entries } = dryRun(c, { ...forecastInput(), world: worldOf([left]) }, ENERGY);
        expect(entries).toEqual([{ node: 'group', start: 0, end: GROUP_TICKS, spawns: [], oldest: { unit: 'main', ttl: 400 }, notes: [] }]);
    });
});

describe('intelChecks', () => {
    const fighting = (units: Campaign['units'], towers: { x: number; y: number; energy: number }[]) =>
        aCampaign({ units, target: breached(towers), plan: { start: 'go', nodes: [node('go', 'attack', ['main'])] } });

    test('survivors, and the target\'s safe mode: on now, or charges ready', () => {
        const left = aRoom('W1N1').withTick(TICK).withMyCreep('m1', 10, 10, { memory: campaignMemory('melee', 'main') }).build();
        expect(intelChecks(aCampaign(), { ...forecastInput(), world: worldOf([left]) }, ENERGY).lines)
            .toEqual(['1 creep left from before count towards the units: main 1']);
        const intel = (controller: object) => ({ W3N1: { controller } as unknown as RoomIntel });
        const seen = aCampaign({ target: aTargetRecord(TICK) });
        expect(intelChecks(seen, forecastInput([], intel({ safeModeEnd: TICK + 100 })), ENERGY).warnings)
            .toEqual([`the target is in safe mode until t${TICK + 100}: attack and dismantle wait it out`]);
        expect(intelChecks(seen, forecastInput([], intel({ safeModeAvailable: 2 })), ENERGY).warnings)
            .toEqual(['they have 2 safe mode charges ready: they can turn it on when we arrive']);
        expect(intelChecks(seen, forecastInput([], intel({ safeModeAvailable: 2, safeModeCooldownEnd: TICK + 1 })), ENERGY).warnings).toEqual([]);
    });

    test('a target never seen: nothing to check its defenses against yet', () => {
        expect(intelChecks(aCampaign(), forecastInput(), ENERGY).warnings).toEqual([
            'W3N1 hasn\'t been seen: its towers, walls and safe mode aren\'t checked yet. '
            + 'They\'re checked once the scout sees it, and the deployment ends there if they rule the plan out',
        ]);
    });

    test('towers where it fights against its healing: fine, worn down, or clearly impossible', () => {
        // A 1,500-energy healer: 5 HEAL (60 a tick), 1,000 hits. One tower 23 from the barrier at 22,25: 150 a tick.
        const far = [{ x: 45, y: 45, energy: 1000 }];
        expect(intelChecks(fighting({ main: { healer: 3 } }, far), forecastInput(), ENERGY).lines)
            .toEqual(['go: 1 tower do 150/tick where it fights; its units heal 180: they outheal them']);
        expect(intelChecks(fighting({ main: { healer: 1 } }, far), forecastInput(), ENERGY).warnings.filter(w => w.startsWith('go:')))
            .toEqual(['go: 1 tower do 150/tick where it fights; its units heal 60: worn down 90/tick; the first creep would last ~12 ticks']);
        const near = [{ x: 24, y: 25, energy: 1000 }, { x: 24, y: 26, energy: 1000 }, { x: 24, y: 24, energy: 5 }];
        expect(intelChecks(fighting({ main: { healer: 1 } }, near), forecastInput(), ENERGY).problems)
            .toEqual(['go: 2 towers do 1200/tick where it fights; its units heal 60: focused, a creep (1k hits) dies within 1 ticks']);
    });

    test('a breach taking half a creep\'s life or more; a starve their storage may stall', () => {
        // 100k hits: a 1,500-energy melee breaks it in a few hundred ticks; a ranged creep takes far longer.
        expect(intelChecks(fighting({ main: { melee: 1 } }, []), forecastInput(), ENERGY).warnings).toEqual([]);
        expect(intelChecks(fighting({ main: { ranged: 1 } }, []), forecastInput(), ENERGY).warnings)
            .toEqual([expect.stringMatching(/^breach: 1 barrier \(100k hits\), ~\d+ ticks at go's \d+\/tick: half a creep's life or more$/)]);
        const drain = aCampaign({
            target: aTargetRecord(TICK, { towers: [{ x: 1, y: 1, energy: 900 }] }),
            plan: { start: 'drain', nodes: [node('drain', 'starve', ['main'], { next: { stalled: 'ready' } })] },
        });
        const intel = { W3N1: { defense: { storedEnergy: 150_000 } } } as unknown as Record<string, RoomIntel>;
        expect(intelChecks(drain, forecastInput([], intel), ENERGY).warnings)
            .toEqual(['drain: towers 900 energy, storage 150k: it may stall (stalled → ready)']);
    });
});

describe('towerCheck', () => {
    const ATTACK = node('attack', 'attack', ['main']);
    const power = (p: Partial<Power>): Power => ({ creeps: 4, cost: 0, spawnTicks: 0, hits: 0, weakest: 0, heal: 0, breaks: 0, work: 0, ...p });

    test('towers focus one creep: W12S12, 2 towers at the wall, 2 melee, a ranged and a 6-HEAL healer', () => {
        // Summed, 6,800 hits against 318 a tick looked like a slow wear; focused, the healer dies in 4 ticks.
        expect(towerCheck(ATTACK, power({ hits: 6800, weakest: 1200, heal: 72, breaks: 680 }), 2, 390, 10_241)).toEqual({
            text: 'attack: 2 towers do 390/tick where it fights; its units heal 72: focused, a creep (1.2k hits) dies within 4 ticks',
            problem: true,
        });
    });

    test('creeps dying while they break it: losses if they finish first, a problem if they all die first', () => {
        const units = power({ hits: 12_000, weakest: 3000, heal: 100, breaks: 1000 });
        expect(towerCheck(ATTACK, units, 1, 400, 30_000)).toEqual({
            text: 'attack: 1 tower do 400/tick where it fights; its units heal 100: focused, a creep dies every ~10 ticks, '
                + 'and breaking 30k hits there takes ~30: expect losses',
            warning: true,
        });
        expect(towerCheck(ATTACK, units, 1, 400, 60_000)).toEqual({
            text: 'attack: 1 tower do 400/tick where it fights; its units heal 100: focused, a creep (3k hits) dies within 10 ticks, '
                + 'and all 4 within ~40 (breaking 60k hits there takes ~60)',
            problem: true,
        });
    });
});

describe('forecastCampaign', () => {
    test('without the lead base, only its problem', () => {
        expect(forecastCampaign(aCampaign(), { ...forecastInput(), bases: [base('W2N1')] }))
            .toEqual({ lines: [], warnings: [], problems: ['lead base W1N1 isn\'t one of your bases'] });
    });
});
