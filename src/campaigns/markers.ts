import { COLORS, DrawCommand } from "visuals/types";
import { shortNumber } from "utils/string_utils";
import { meetingPointOf, TARGET_MAX_AGE, TARGET_REFRESH_INTERVAL } from "./target";
import { Campaign, Objective } from "./types";

/** Tower ranges drawn around their towers: full damage within 5, least beyond 20. */
const TOWER_RANGES = [TOWER_OPTIMAL_RANGE, TOWER_FALLOFF_RANGE];
const LABEL_SIZE = 0.35;

const OBJECTIVE_LETTERS: { readonly [type: string]: string } = {
    [STRUCTURE_SPAWN]: 'S',
    [STRUCTURE_TOWER]: 'T',
    [STRUCTURE_EXTENSION]: 'E',
    [STRUCTURE_STORAGE]: 'St',
    [STRUCTURE_TERMINAL]: 'Te',
    [STRUCTURE_RAMPART]: 'R',
    [STRUCTURE_WALL]: 'W',
    [STRUCTURE_LINK]: 'L',
    [STRUCTURE_LAB]: 'La',
};

/** True while the campaign's visuals are on (`cmd.campaign.visuals`). */
export function isDisplayed(c: Campaign, tick: number): boolean {
    return c.display !== undefined && tick < c.display.until;
}

/**
 * The campaign's markers by room (docs/CAMPAIGNS.md, "Visuals"), from what it last saw, so they
 * show without vision. In the target room: tower ranges, the planned breach paths, the barriers
 * numbered in order with their hits, the objectives (faded once old, crossed out once destroyed)
 * and the drain tiles. In the meeting room: the meeting point.
 */
export function campaignMarkers(c: Campaign, tick: number): Map<RoomName, DrawCommand[]> {
    const rooms = new Map<RoomName, DrawCommand[]>();
    const add = (room: RoomName, commands: readonly DrawCommand[]) => {
        rooms.set(room, [...rooms.get(room) ?? [], ...commands]);
    };

    const target = c.target;
    if (target) {
        const old = tick - target.seenAt > TARGET_MAX_AGE;
        const commands: DrawCommand[] = [];
        for (const tower of target.towers) {
            for (const range of TOWER_RANGES) {
                commands.push(squareAround(tower.x, tower.y, range, COLORS.bad, range === TOWER_OPTIMAL_RANGE ? 0.35 : 0.2));
            }
        }
        for (const path of target.breach?.paths ?? []) {
            commands.push({
                kind: 'line',
                points: path.map(i => [i % 50, Math.floor(i / 50)] as const),
                color: COLORS.warn, width: 0.15, opacity: 0.5, dashed: true,
            });
        }
        (target.breach?.barriers ?? []).forEach((b, i) => {
            commands.push(
                { kind: 'outline', x: b.x - 0.5, y: b.y - 0.5, width: 1, height: 1, color: COLORS.warn, opacity: 0.8 },
                { kind: 'glyph', text: `${i + 1}`, x: b.x, y: b.y, color: COLORS.warn, size: 0.5, opacity: 0.9 },
                label(shortNumber(b.hits), b.x, b.y, COLORS.warn),
            );
        });
        for (const o of target.objectives) {
            commands.push(...objectiveMarker(o, tick, old));
        }
        for (const t of target.drainTiles) {
            commands.push({ kind: 'glyph', text: '◇', x: t.x, y: t.y, color: COLORS.good, size: 0.6, opacity: 0.8 });
        }
        add(c.targetRoom, commands);
    }

    const meeting = meetingPointOf(c);
    if (meeting) {
        add(meeting.roomName, [
            { kind: 'outline', x: meeting.x - 1.5, y: meeting.y - 1.5, width: 3, height: 3, color: COLORS.good, opacity: 0.6, dashed: true },
            { kind: 'glyph', text: '⚑', x: meeting.x, y: meeting.y, color: COLORS.good, size: 0.7, opacity: 0.9 },
            label(`${c.id} meet`, meeting.x, meeting.y, COLORS.good),
        ]);
    }
    return rooms;
}

function objectiveMarker(o: Objective, tick: number, old: boolean): DrawCommand[] {
    if (o.destroyedAt !== undefined) {
        return [{ kind: 'glyph', text: '✕', x: o.x, y: o.y, color: COLORS.dim, size: 0.6, opacity: 0.6 }];
    }
    const age = tick - o.lastSeen;
    const parts = [shortNumber(o.hits)];
    if (o.rampartHits !== undefined) {
        parts.push(`R ${shortNumber(o.rampartHits)}`);
    }
    if (age > 2 * TARGET_REFRESH_INTERVAL) {
        parts.push(`${age}t ago`);
    }
    const letter = OBJECTIVE_LETTERS[o.type] ?? o.type.charAt(0).toUpperCase();
    return [
        { kind: 'glyph', text: letter, x: o.x, y: o.y, color: COLORS.bad, size: 0.6, opacity: old ? 0.4 : 0.9 },
        label(parts.join(' · '), o.x, o.y, old ? COLORS.dim : COLORS.bad),
    ];
}

/** Small text just below a tile. */
function label(text: string, x: number, y: number, color: string): DrawCommand {
    return { kind: 'glyph', text, x, y: y + 0.6, color, size: LABEL_SIZE, opacity: 0.8 };
}

/** The tiles within `range` of (x, y), as an outline kept inside the room. */
function squareAround(x: number, y: number, range: number, color: string, opacity: number): DrawCommand {
    const left = Math.max(-0.5, x - range - 0.5);
    const top = Math.max(-0.5, y - range - 0.5);
    const right = Math.min(49.5, x + range + 0.5);
    const bottom = Math.min(49.5, y + range + 0.5);
    return { kind: 'outline', x: left, y: top, width: right - left, height: bottom - top, color, opacity };
}
