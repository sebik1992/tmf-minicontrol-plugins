/**
 * Layout + template data builders (pure, no tmc access).
 * Coordinates are Manialink v3 units (-160..160 x, -90..90 y); the core converts them for TmForever.
 *
 * TmForever layering between separate manialink pages is not reliable, so the pages never overlap:
 * the per-player panel leaves the strip below the header empty, and the timer page draws only there.
 */
import { DIFFICULTY_NAMES, ENV_NAMES, type TmxTrack } from "./tmx";

const CARD_W = 66;
const GAP = 4;
const PAD = 4;
const W = PAD * 2 + CARD_W * 3 + GAP * 2; // 214

export const LAYOUT = {
    x: -W / 2,
    y: 50,
    w: W,
    h: 96,
    pad: PAD,
    headerH: 8,
    /** strip owned by the timer page (the panel draws nothing here) */
    stripTop: -8,
    stripH: 6,
    bodyTop: -14,
    barY: -9.75,
    barH: 2.5,
    barW: W - PAD * 2,
    cardTop: -16,
    cardW: CARD_W,
    cardH: 76,
    gap: GAP,
    imgW: 60,
    imgH: 45,
    buttonY: -70,
};

export function cardX(index: number, total: number): number {
    // centre the row when fewer than 3 candidates are available
    const rowW = total * CARD_W + (total - 1) * GAP;
    const start = (W - rowW) / 2;
    return round(start + index * (CARD_W + GAP));
}

export function round(n: number): number {
    return Math.round(n * 100) / 100;
}

/** 0:32.45 / 1:02.10 */
export function formatAuthorTime(ms: number): string {
    if (!(ms > 0)) return "-:--.--";
    const totalCs = Math.floor(ms / 10); // truncate like the game does
    const cs = totalCs % 100;
    const s = Math.floor(totalCs / 100) % 60;
    const m = Math.floor(totalCs / 6000);
    return `${m}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

/**
 * Flat background of a card without an image, tinted by environment (TMX ids), with a readable text
 * colour on top. 3-digit TM colours.
 */
export const ENV_TINT: Record<number, { bg: string; fg: string }> = {
    1: { bg: "eee", fg: "555" }, // Snow: white
    2: { bg: "e72", fg: "421" }, // Desert: orange
    3: { bg: "253", fg: "cdc" }, // Rally: dark green
    4: { bg: "dc2", fg: "443" }, // Island: yellow
    5: { bg: "773", fg: "eed" }, // Coast: olive
    6: { bg: "136", fg: "ccd" }, // Bay: navy
    7: { bg: "777", fg: "eee" }, // Stadium: gray
};
const NO_TINT = { bg: "000", fg: "666" };

export function envTint(t: TmxTrack) {
    return ENV_TINT[t.environment] ?? NO_TINT;
}

export function envLabel(t: TmxTrack): string {
    const env = ENV_NAMES[t.environment] ?? "?";
    if (t.car && t.car !== t.environment) return `${env} / ${ENV_NAMES[t.car] ?? "?"}Car`;
    return env;
}

/** Minimal XML-attribute escaping that keeps TM $-codes (core htmlEntities is used when available). */
export function escapeAttr(str: string): string {
    return (str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;")
        .replace(/--/g, "-&#45;")
        .replace(/\$[lh](\[.*?\])?/gi, "");
}

/** "$0c0Beginner" … "$f33Lunatic"; "" when TMX has no difficulty */
export function difficultyLabel(d: number | null | undefined): string {
    if (d === null || d === undefined || !DIFFICULTY_NAMES[d]) return "";
    const color = ["0c0", "fc0", "f80", "f33"][d];
    return `$${color}${DIFFICULTY_NAMES[d]}`;
}

export interface CardInput {
    track: TmxTrack;
    image: string;
    /** square in-game thumbnail (true) or 4:3 screenshot (false) */
    imageSquare?: boolean;
    action?: string;
}

export interface BuildOptions {
    escape?: (s: string) => string;
    revealed?: boolean;
    counts?: number[];
    winner?: number;
    /** index of the card this panel's recipient voted for */
    myVote?: number;
    /** show the running vote counts (while voting) */
    live?: boolean;
}

export function buildPanelData(cards: CardInput[], subtitle: string, opts: BuildOptions = {}) {
    const esc = opts.escape ?? escapeAttr;
    return {
        L: LAYOUT,
        title: opts.revealed ? "VOTE RESULTS" : "VOTE FOR THE NEXT TRACK",
        subtitle: esc(subtitle),
        revealed: opts.revealed === true,
        live: opts.live === true && opts.revealed !== true,
        /** the recipient has voted: their VOTE buttons are gone */
        voted: opts.myVote !== undefined && opts.myVote >= 0,
        cards: cards.map((c, i) => {
            const votes = opts.counts?.[i] ?? 0;
            return {
                x: cardX(i, cards.length),
                cx: round(LAYOUT.cardW / 2),
                name: esc(c.track.name),
                author: esc(c.track.author),
                env: esc(envLabel(c.track)),
                at: formatAuthorTime(c.track.authorTime),
                difficulty: difficultyLabel(c.track.difficulty),
                tags: esc((c.track.tagNames ?? []).join("/")),
                tint: envTint(c.track).bg,
                tintText: envTint(c.track).fg,
                image: c.image ? esc(c.image) : "",
                // a square thumbnail is drawn square (imgH x imgH), centred in the 4:3 image area
                imgW: c.imageSquare ? LAYOUT.imgH : LAYOUT.imgW,
                imgX: c.imageSquare ? round(3 + (LAYOUT.imgW - LAYOUT.imgH) / 2) : 3,
                action: c.action ?? "",
                votes,
                votesLabel: `${votes} ${votes === 1 ? "vote" : "votes"}`,
                winner: opts.revealed === true && opts.winner === i,
                mine: opts.myVote === i,
            };
        }),
    };
}

export function buildTimerData(remaining: number, total: number, text: string, esc: (s: string) => string = escapeAttr) {
    const frac = total > 0 ? Math.max(0, Math.min(1, remaining / total)) : 0;
    return {
        L: LAYOUT,
        fillW: round(LAYOUT.barW * frac),
        text: esc(text),
        urgent: remaining <= 5,
    };
}
