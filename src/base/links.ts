import { LinkTransferIntent } from "intents/types";
import { getMyStructures, getRange } from "snapshot/queries";
import { Pos, RoomSnapshot, StructureSnapshot } from "snapshot/types";
import { CONTROLLER_CONTAINER_RANGE } from "tasks/energy_piles";

/**
 * Links move energy to the controller and to storage, so nobody carries it there:
 *
 * - A **source link** (next to a source container) is filled by the source's miner, which has a
 *   CARRY part when the link exists (see `tasks/mine_task.ts`). It sends to the controller link
 *   when that's low, else to the core link.
 * - The **controller link** (next to the controller container) feeds the static upgraders
 *   standing next to it (see `tasks/upgrade_task.ts`). The container stays as their buffer and
 *   backup, for spots that aren't next to the link and for when the link can't keep up.
 * - The **core link** (next to storage) is where source energy lands, and the filler empties it
 *   into storage. When the controller link is low and no source link can refill it, the filler
 *   fills the core link from storage instead and it sends to the controller (see
 *   `tasks/fill_task.ts`).
 *
 * A transfer loses 3% and puts the sender on a cooldown of one tick per tile of distance.
 */

/** A link is the core link within this range of storage (the layout puts it in the storage's ring). */
export const CORE_LINK_RANGE = 2;

/** A link is a source link within this range of a source (it's next to the source's container). */
export const SOURCE_LINK_RANGE = 2;

/** The controller link is low (sent to) once it has room for at least this much. */
export const LINK_SEND_MIN = 400;

/** A source link sends once it holds this much, so it doesn't spend its cooldown on scraps. */
export const SOURCE_LINK_SEND_MIN = 400;

export interface BaseLinks {
    readonly core?: StructureSnapshot;
    readonly controller?: StructureSnapshot;
    readonly sources: readonly StructureSnapshot[];
}

type Tile = { readonly x: number, readonly y: number };

/** Range between two tiles of the same room. */
export function tileRange(a: Tile, b: Tile): number {
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

/** True for a link within upgrade range of the controller (like the controller container). */
export function isControllerLinkPos(pos: Tile, controller: Tile | undefined): boolean {
    return controller !== undefined && tileRange(pos, controller) <= CONTROLLER_CONTAINER_RANGE;
}

/**
 * The base's links, by where they are: the controller link is the closest of my links within
 * range 3 of the controller, the core link the closest other link within range 2 of my storage,
 * and source links the others within range 2 of a source.
 */
export function findLinks(room: RoomSnapshot): BaseLinks {
    const links = getMyStructures(room, STRUCTURE_LINK);
    const controllerPos = room.controller?.pos;
    const byRange = (to: Pos) => (a: StructureSnapshot, b: StructureSnapshot) => getRange(a.pos, to) - getRange(b.pos, to);
    const controller = controllerPos
        ? links.filter(l => isControllerLinkPos(l.pos, controllerPos)).sort(byRange(controllerPos))[0]
        : undefined;
    const storage = getMyStructures(room, STRUCTURE_STORAGE)[0];
    const core = storage
        ? links.filter(l => l !== controller && getRange(l.pos, storage.pos) <= CORE_LINK_RANGE).sort(byRange(storage.pos))[0]
        : undefined;
    const sources = links.filter(l => l !== controller && l !== core
        && room.sources.some(s => getRange(l.pos, s.pos) <= SOURCE_LINK_RANGE));
    return { core, controller, sources };
}

/** The source link a miner standing at `pos` can fill, if any: a source link next to it. */
export function sourceLinkNextTo(links: BaseLinks, pos: Pos): StructureSnapshot | undefined {
    return links.sources.find(l => getRange(l.pos, pos) <= 1);
}

const energyOf = (s: StructureSnapshot) => s.store?.energy ?? 0;
const freeOf = (s: StructureSnapshot) => s.store?.freeCapacity ?? 0;

function controllerLinkLow(links: BaseLinks): boolean {
    return links.controller !== undefined && freeOf(links.controller) >= LINK_SEND_MIN;
}

/**
 * True when the filler should fill the core link from storage: the controller link is low and
 * no source link has enough to refill it.
 */
export function coreLinkWantsEnergy(links: BaseLinks): boolean {
    return links.core !== undefined && controllerLinkLow(links) && freeOf(links.core) > 0
        && !links.sources.some(l => energyOf(l) >= SOURCE_LINK_SEND_MIN);
}

/** True when the filler should empty the core link into storage: it holds energy the controller link doesn't need. */
export function coreLinkHasSurplus(links: BaseLinks): boolean {
    return links.core !== undefined && energyOf(links.core) > 0 && !controllerLinkLow(links);
}

function transfer(from: StructureSnapshot, to: StructureSnapshot, amount: number): LinkTransferIntent {
    return { kind: 'linkTransfer', linkId: from.id as Id<StructureLink>, targetId: to.id as Id<StructureLink>, amount };
}

/**
 * Each link off cooldown sends at most once a tick, as much as fits:
 * 1. Source links holding SOURCE_LINK_SEND_MIN (fullest first) send to the controller link while
 *    it has room for LINK_SEND_MIN, else to the core link while it has room.
 * 2. The core link sends to the controller link if it still has room for LINK_SEND_MIN.
 * Room is counted down as transfers are planned, so two links never overfill one.
 */
export function decideLinkIntents(room: RoomSnapshot): LinkTransferIntent[] {
    const { core, controller, sources } = findLinks(room);
    const ready = (l: StructureSnapshot) => (l.cooldown ?? 0) === 0;
    const intents: LinkTransferIntent[] = [];
    let controllerFree = controller ? freeOf(controller) : 0;
    let coreFree = core ? freeOf(core) : 0;

    const senders = sources.filter(l => ready(l) && energyOf(l) >= SOURCE_LINK_SEND_MIN)
        .sort((a, b) => energyOf(b) - energyOf(a));
    for (const link of senders) {
        if (controller && controllerFree >= LINK_SEND_MIN) {
            const amount = Math.min(energyOf(link), controllerFree);
            intents.push(transfer(link, controller, amount));
            controllerFree -= amount;
        } else if (core && coreFree > 0) {
            const amount = Math.min(energyOf(link), coreFree);
            intents.push(transfer(link, core, amount));
            coreFree -= amount;
        }
    }

    if (core && controller && ready(core) && controllerFree >= LINK_SEND_MIN && energyOf(core) > 0) {
        intents.push(transfer(core, controller, Math.min(energyOf(core), controllerFree)));
    }
    return intents;
}
