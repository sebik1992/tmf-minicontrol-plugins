/**
 * Pure candidate-selection logic (no tmc / network access), so it can be unit tested.
 */
import { STADIUM_ID, type TmxTrack, VANILLA_IDS } from "./tmx";

export interface Criteria {
    /** hard limit, exclusive (ms) */
    maxAuthorTime: number;
    preferredMin: number;
    preferredMax: number;
    relaxedMin: number;
    relaxedMax: number;
    /** environments the server can load (1-based TMX ids) */
    allowedEnvs: number[];
}

export const DEFAULT_CRITERIA: Criteria = {
    maxAuthorTime: 75_000,
    preferredMin: 15_000,
    preferredMax: 45_000,
    relaxedMin: 10_000,
    relaxedMax: 60_000,
    allowedEnvs: VANILLA_IDS,
};

export type Rng = () => number;

/** Strip TrackMania formatting codes ($o, $fff, $$ ...). */
export function stripFormatting(name: string): string {
    return (name ?? "")
        .replace(/\$\$/g, "\uE000")
        .replace(/\$([0-9a-f]{3}|[0-9a-z<>]|$)/gi, "")
        .replace(/\uE000/g, () => "$");
}

/** Case-insensitive substring match ("old" matches "COLD SHORE 2"). Empty phrase matches everything. */
export function matchesPhrase(name: string, phrase: string): boolean {
    const p = (phrase ?? "").trim().toLowerCase();
    if (!p) return true;
    return stripFormatting(name).toLowerCase().includes(p);
}

export function trackKey(t: Pick<TmxTrack, "site" | "id">): string {
    return `${t.site}:${t.id}`;
}

export interface Exclusions {
    /** `${site}:${id}` keys */
    keys: Set<string>;
    /** map UIds */
    uids: Set<string>;
}

/** Hard criteria. A track failing any of these is never offered. */
export function hardReject(t: TmxTrack, c: Criteria, ex: Exclusions): string | null {
    if (t.primaryType !== 0) return "not a Race track";
    if (t.unlimiterVersion !== null && t.unlimiterVersion !== undefined) return "built with TMUnlimiter";
    if (!VANILLA_IDS.includes(t.environment)) return "non-vanilla environment";
    if (!VANILLA_IDS.includes(t.car)) return "non-vanilla car";
    if (!c.allowedEnvs.includes(t.environment)) return "environment not available on this server";
    if (!(t.authorTime > 0)) return "no author time";
    if (t.authorTime >= c.maxAuthorTime) return "author time too long";
    if (ex.keys.has(trackKey(t))) return "already played";
    if (t.uid && ex.uids.has(t.uid)) return "already played";
    return null;
}

export interface Tier {
    label: string;
    phrase: boolean;
    at: "preferred" | "relaxed" | "any";
}

/** Soft criteria as an ordered list: phrase first, then the author-time window. */
export const TIERS: Tier[] = [
    { label: "phrase, preferred AT", phrase: true, at: "preferred" },
    { label: "phrase, relaxed AT", phrase: true, at: "relaxed" },
    { label: "phrase, any AT", phrase: true, at: "any" },
    { label: "random, preferred AT", phrase: false, at: "preferred" },
    { label: "random, relaxed AT", phrase: false, at: "relaxed" },
    { label: "random, any AT", phrase: false, at: "any" },
];

export function fitsTier(t: TmxTrack, tier: Tier, c: Criteria, phrase: string): boolean {
    if (tier.phrase && !matchesPhrase(t.name, phrase)) return false;
    if (tier.at === "preferred" && (t.authorTime < c.preferredMin || t.authorTime > c.preferredMax)) return false;
    if (tier.at === "relaxed" && (t.authorTime < c.relaxedMin || t.authorTime > c.relaxedMax)) return false;
    return true;
}

/** Index of the best tier the track fits (always fits a "random, any AT" tier). */
export function tierOf(t: TmxTrack, c: Criteria, phrase: string): number {
    return TIERS.findIndex((tier) => fitsTier(t, tier, c, phrase));
}

/** Unique tracks that pass the hard criteria. */
export function eligibleTracks(tracks: TmxTrack[], c: Criteria, ex: Exclusions): TmxTrack[] {
    const seen = new Set<string>();
    const out: TmxTrack[] = [];
    for (const t of tracks) {
        const k = trackKey(t);
        if (seen.has(k)) continue;
        seen.add(k);
        if (hardReject(t, c, ex) === null) out.push(t);
    }
    return out;
}

export interface Weights {
    /** weight of the Stadium environment against 1 for every other environment (1/3 = three times less likely) */
    stadium: number;
    /** per-track factor, e.g. the recent-loser penalty; 1 = neutral */
    trackFactor?: (t: TmxTrack) => number;
    /**
     * How much an environment's share grows with its tracks: its weight is (sum of its track
     * weights) ^ envPool. 0 = every environment equal however many tracks it has, 0.5 = square
     * root (default), 1 = every track equally likely.
     */
    envPool?: number;
}

export const DEFAULT_ENV_POOL = 0.5;
export const DEFAULT_WEIGHTS: Weights = { stadium: 1 / 3, envPool: DEFAULT_ENV_POOL };

/** Index picked with probability proportional to its weight (uniform if all weights are 0). */
export function weightedIndex(weights: number[], rng: Rng): number {
    const total = weights.reduce((a, b) => a + b, 0);
    if (!(total > 0)) return Math.floor(rng() * weights.length);
    let r = rng() * total;
    for (let i = 0; i < weights.length; i++) {
        r -= weights[i];
        if (r < 0) return i;
    }
    return weights.length - 1;
}

/**
 * Environment first, then a track. An environment's weight comes from its own tracks:
 * (sum of their weights) ^ envPool, times 1/stadiumBias for Stadium. A track's weight is 1, except
 * recent losers, so a penalised track that is alone in its environment also lowers that environment.
 * Inside the environment each track is picked by its own weight.
 */
export function drawEnvThenTrack(options: TmxTrack[], rng: Rng, w: Weights): TmxTrack {
    const trackWeight = (t: TmxTrack) => Math.max(0, w.trackFactor ? w.trackFactor(t) : 1);
    const exponent = Math.max(0, w.envPool ?? DEFAULT_ENV_POOL);
    const envs = [...new Set(options.map((t) => t.environment))];
    const envWeights = envs.map((e) => {
        const sum = options.filter((t) => t.environment === e).reduce((a, t) => a + trackWeight(t), 0);
        const base = exponent === 0 ? 1 : sum ** exponent;
        return (e === STADIUM_ID ? w.stadium : 1) * base;
    });
    const env = envs[weightedIndex(envWeights, rng)];
    const inEnv = options.filter((t) => t.environment === env);
    return inEnv[weightedIndex(inEnv.map(trackWeight), rng)];
}

export interface CardPick {
    track: TmxTrack;
    tier: number;
}

/**
 * Picks the next card of a vote, given the cards already chosen.
 *
 *  - At most one Stadium card per vote (unless nothing but Stadium is left).
 *  - Three different environments whenever the pool has them: the card comes from the best tier that
 *    has an environment not yet in the vote, going down through all tiers, phrase tiers before random
 *    ones. Only when no tier has a new environment does it repeat one, from the best tier.
 *  - Inside that set: environment first, then a track (see drawEnvThenTrack).
 *
 * `pool` holds eligible tracks (see eligibleTracks) that are not in the vote yet.
 */
export function pickNext(
    pool: TmxTrack[],
    chosen: TmxTrack[],
    phrase: string,
    c: Criteria,
    rng: Rng = Math.random,
    w: Weights = DEFAULT_WEIGHTS,
): CardPick | null {
    const stadiumTaken = chosen.some((t) => t.environment === STADIUM_ID);
    let options = stadiumTaken ? pool.filter((t) => t.environment !== STADIUM_ID) : pool;
    if (options.length === 0) options = pool; // only Stadium left (e.g. a Nations server)
    if (options.length === 0) return null;

    const tiers = options.map((t) => tierOf(t, c, phrase));
    const best = Math.min(...tiers);
    const used = new Set(chosen.map((t) => t.environment));
    const inTier = (n: number) => options.filter((_, i) => tiers[i] === n);
    const fresh = (list: TmxTrack[]) => list.filter((t) => !used.has(t.environment));

    // a new environment from the best tier that has one; a repeat only when no tier has one
    let set: CardPick[] = [];
    for (let n = best; n < TIERS.length && set.length === 0; n++) set = fresh(inTier(n)).map((track) => ({ track, tier: n }));
    if (set.length === 0) set = inTier(best).map((track) => ({ track, tier: best }));
    const track = drawEnvThenTrack(
        set.map((p) => p.track),
        rng,
        w,
    );
    return set.find((p) => p.track === track)!;
}

/** Picks a whole vote (no download checks) – used by status/tests; the plugin picks card by card. */
export function pickVote(
    tracks: TmxTrack[],
    phrase: string,
    c: Criteria,
    ex: Exclusions,
    rng: Rng = Math.random,
    count = 3,
    w: Weights = DEFAULT_WEIGHTS,
): CardPick[] {
    const pool = eligibleTracks(tracks, c, ex);
    const out: CardPick[] = [];
    while (out.length < count) {
        const p = pickNext(
            pool,
            out.map((o) => o.track),
            phrase,
            c,
            rng,
            w,
        );
        if (!p) break;
        pool.splice(pool.indexOf(p.track), 1);
        out.push(p);
    }
    return out;
}

/**
 * Tracks that were offered in a vote but not chosen become less likely for a while.
 * Right after losing a track's weight factor is `initial`; it recovers linearly with every
 * following vote and is back to 1 after `recoveryVotes` votes. Losing again restarts the penalty.
 */
export class LoserPenalty {
    private lostAt = new Map<string, number>();
    private votes = 0;
    initial: number;
    recoveryVotes: number;

    constructor(initial = 0.25, recoveryVotes = 4) {
        this.initial = initial;
        this.recoveryVotes = recoveryVotes;
    }

    /** call once per finished vote, with the keys of the tracks that were not chosen */
    recordVote(loserKeys: string[]) {
        this.votes++;
        for (const k of loserKeys) this.lostAt.set(k, this.votes);
        for (const [k, at] of this.lostAt) if (this.votes - at >= this.recoveryVotes) this.lostAt.delete(k);
    }

    factor(key: string): number {
        const at = this.lostAt.get(key);
        if (at === undefined || this.recoveryVotes <= 0) return 1;
        const elapsed = this.votes - at;
        const init = Math.min(1, Math.max(0, this.initial));
        return Math.min(1, init + (1 - init) * (elapsed / this.recoveryVotes));
    }

    get size(): number {
        return this.lostAt.size;
    }
}
