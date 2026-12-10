import { Campaign } from "./types";

/** Ended campaigns (done or cancelled) are kept this long, for `cmd.campaign.list(true)`. */
export const ENDED_CAMPAIGN_TTL = 5000;

/** What's needed to create a campaign; the id, status and creation tick are filled in. */
export type CampaignSpec = Omit<Campaign, 'id' | 'status' | 'createdAt'>;

/** Typed access to `Memory.campaigns`. Takes the Memory object so tests can pass a fake. */
export class CampaignStore {
    constructor(private readonly memory: Memory) { }

    all(): Campaign[] {
        return Object.values(this.memory.campaigns);
    }

    get(id: string): Campaign | undefined {
        return this.memory.campaigns[id];
    }

    /** Saves a new campaign as a draft. */
    add(spec: CampaignSpec, tick: number): Campaign {
        const campaign: Campaign = { ...spec, id: `c${this.memory.nextCampaignId++}`, status: 'draft', createdAt: tick };
        this.memory.campaigns[campaign.id] = campaign;
        return campaign;
    }

    /** Merges changes into a campaign. Keys set to undefined are removed. */
    update(id: string, patch: Partial<Campaign>): Campaign | undefined {
        const existing = this.memory.campaigns[id];
        if (!existing) {
            return undefined;
        }
        const updated: Record<string, unknown> = { ...existing, ...patch };
        for (const key of Object.keys(updated)) {
            if (updated[key] === undefined) {
                delete updated[key];
            }
        }
        this.memory.campaigns[id] = updated as unknown as Campaign;
        return this.memory.campaigns[id];
    }

    /** Deletes ended campaigns past ENDED_CAMPAIGN_TTL, and switches off expired panels. */
    prune(tick: number): void {
        for (const c of this.all()) {
            const ended = c.status === 'done' || c.status === 'cancelled';
            if (ended && c.endedAt !== undefined && tick - c.endedAt > ENDED_CAMPAIGN_TTL) {
                delete this.memory.campaigns[c.id];
            } else if (c.display && tick >= c.display.until) {
                this.update(c.id, { display: undefined });
            }
        }
    }
}
