import { Campaign, Deployment, NodeRun, TargetRecord } from "campaigns/types";

/**
 * An assault campaign on W3N1 led by W1N1 (scout → group → attack, unit main: a melee and a
 * healer), meeting in W2N1 at 5,25. Active only if given a deployment (see `deployedAt`).
 */
export function aCampaign(overrides: Partial<Campaign> = {}): Campaign {
    return {
        id: 'c1', targetRoom: 'W3N1', status: 'ready', createdAt: 0, template: 'assault', goal: { kind: 'spawnsTowers' },
        leadBase: 'W1N1', helpers: 'auto',
        units: { main: { melee: 1, healer: 1 } },
        plan: {
            start: 'scout',
            nodes: [
                { id: 'scout', kind: 'scout', units: [] },
                { id: 'group', kind: 'group', units: ['main'] },
                { id: 'attack', kind: 'attack', units: ['main'] },
            ],
        },
        meetingPoint: { roomName: 'W2N1', x: 5, y: 25 },
        ...overrides,
    };
}

/** The campaign, active, running `running` (started at `tick` unless given). */
export function deployedAt(c: Campaign, running: Partial<NodeRun> & { id: string }, tick = 100, extra: Partial<Deployment> = {}): Campaign {
    return {
        ...c,
        status: 'active',
        deployments: 1,
        deployment: {
            number: 1, startedAt: tick, path: [], creeps: [], spawned: 0, lost: 0,
            running: { startedAt: tick, ...running },
            ...extra,
        },
    };
}

/** A target record seen at `seenAt`, with one spawn left at 25,25. */
export function aTargetRecord(seenAt: number, overrides: Partial<TargetRecord> = {}): TargetRecord {
    return {
        seenAt,
        objectives: [{ id: 'spawn1' as Id<Structure>, type: STRUCTURE_SPAWN, x: 25, y: 25, hits: 5000, lastSeen: seenAt }],
        towers: [],
        drainTiles: [],
        ...overrides,
    };
}

/** Memory for a campaign creep of a unit. */
export function campaignMemory(role: CreepMemory['role'], unit: string | undefined, taskName = 'W1N1_campaign_1', campaign = 'c1'): CreepMemory {
    return { taskName, baseRoomName: 'W1N1', role, campaign, ...(unit ? { unit } : {}) };
}
