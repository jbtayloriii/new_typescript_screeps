import { describe, expect, test } from '@jest/globals';
import { createTestMemory } from 'testing/memory';
import { CampaignSpec, CampaignStore, ENDED_CAMPAIGN_TTL } from './store';

const spec: CampaignSpec = {
    targetRoom: 'W3N3', goal: { kind: 'spawnsTowers' }, leadBase: 'W1N1', helpers: 'auto',
    units: { main: { melee: 1 } }, plan: { start: 'a', nodes: [] },
};

describe('CampaignStore', () => {
    test('adds drafts with short ids, and updates (undefined removes a key)', () => {
        const store = new CampaignStore(createTestMemory());
        const c = store.add(spec, 10);
        expect(c).toMatchObject({ id: 'c1', status: 'draft', createdAt: 10 });
        expect(store.add(spec, 11).id).toBe('c2');
        store.update('c1', { meetingPoint: { x: 1, y: 1, roomName: 'W2N3' } });
        expect(store.update('c1', { meetingPoint: undefined })).not.toHaveProperty('meetingPoint');
        expect(store.update('nope', {})).toBeUndefined();
    });

    test('prunes ended campaigns after a while, and switches off expired panels', () => {
        const store = new CampaignStore(createTestMemory());
        store.add(spec, 0);
        store.add(spec, 0);
        store.update('c1', { status: 'cancelled', endedAt: 100 });
        store.update('c2', { display: { room: 'W1N1', until: 50 } });
        store.prune(100 + ENDED_CAMPAIGN_TTL);
        expect(store.get('c1')).toBeDefined();
        expect(store.get('c2')?.display).toBeUndefined();
        store.prune(101 + ENDED_CAMPAIGN_TTL);
        expect(store.get('c1')).toBeUndefined();
    });
});
