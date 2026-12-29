/** The HUD's panels. See docs/VISUALS.md. */
export type PanelName = 'header' | 'tasks' | 'spawn' | 'economy' | 'power';

export const ALL_PANELS: readonly PanelName[] = ['header', 'tasks', 'spawn', 'economy', 'power'];
/** `power` is left out: only RCL 8 bases have anything to show in it. */
export const DEFAULT_PANELS: readonly PanelName[] = ['header', 'tasks', 'spawn', 'economy'];

/** Overlays drawn in the room itself. Never in 'all' or the defaults, since they're busy. */
export type OverlayName = 'layout';
export const ALL_OVERLAYS: readonly OverlayName[] = ['layout'];

/** Anything `cmd.visuals` can switch on: HUD panels and overlays. */
export type VisualName = PanelName | OverlayName;

export function isPanel(name: VisualName): name is PanelName {
    return (ALL_PANELS as readonly string[]).includes(name);
}

/** Text colors, kept few so the HUD reads at a glance. */
export const COLORS = {
    title: '#ffd166',
    text: '#e6e6e6',
    dim: '#9a9a9a',
    good: '#81c784',
    warn: '#ffb74d',
    bad: '#e57373',
    background: '#101418',
    barEmpty: '#2a3036',
} as const;

export type Color = typeof COLORS[keyof typeof COLORS];

/** One line of a panel: text, optionally followed by a bar filling the rest of the line. */
export interface Row {
    readonly text: string;
    readonly color?: Color;
    readonly bar?: { readonly fraction: number; readonly color: Color };
}

export interface Panel {
    readonly title: string;
    readonly rows: readonly Row[];
}

/** Plain drawing instructions, so layout can be tested without `RoomVisual`. */
export type DrawCommand =
    | { readonly kind: 'rect'; readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly fill: string; readonly opacity: number }
    | { readonly kind: 'text'; readonly text: string; readonly x: number; readonly y: number; readonly color: string; readonly size: number }
    /** A short label centered on a room tile. */
    | { readonly kind: 'glyph'; readonly text: string; readonly x: number; readonly y: number; readonly color: string; readonly size: number; readonly opacity: number }
    /** A line through points (room tile coordinates). */
    | { readonly kind: 'line'; readonly points: readonly (readonly [number, number])[]; readonly color: string; readonly width: number; readonly opacity: number; readonly dashed?: boolean }
    /** An unfilled rectangle. */
    | { readonly kind: 'outline'; readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly color: string; readonly opacity: number; readonly dashed?: boolean };

/** Saved per room in `Memory.visuals`: which panels and overlays to draw, until which tick. */
export interface VisualSettings {
    readonly panels: readonly VisualName[];
    readonly until: number;
}
