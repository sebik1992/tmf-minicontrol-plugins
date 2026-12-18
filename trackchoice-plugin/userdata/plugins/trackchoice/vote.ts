/**
 * Pure vote bookkeeping (no tmc access) – one vote per login, which can be changed until the vote closes.
 */
import type { Rng } from "./selector";

/** ok = first vote, changed = moved to another option, same = clicked the option already voted for */
export type CastResult = "ok" | "changed" | "same" | "closed" | "invalid";

export default class VoteSession<T = unknown> {
    readonly options: T[];
    private votes = new Map<string, number>();
    open = true;

    constructor(options: T[]) {
        this.options = options;
    }

    cast(login: string, index: number): CastResult {
        if (!this.open) return "closed";
        if (!Number.isInteger(index) || index < 0 || index >= this.options.length) return "invalid";
        const previous = this.votes.get(login);
        if (previous === index) return "same";
        this.votes.set(login, index);
        return previous === undefined ? "ok" : "changed";
    }

    voteOf(login: string): number | undefined {
        return this.votes.get(login);
    }

    get totalVotes(): number {
        return this.votes.size;
    }

    counts(): number[] {
        const out = this.options.map(() => 0);
        for (const idx of this.votes.values()) out[idx]++;
        return out;
    }

    /** Closes the vote and returns the winner index. Ties (incl. "no votes at all") are broken at random. */
    close(rng: Rng = Math.random): { winner: number; counts: number[]; tie: boolean } {
        this.open = false;
        const counts = this.counts();
        const max = Math.max(...counts);
        const leaders = counts.map((c, i) => (c === max ? i : -1)).filter((i) => i >= 0);
        const winner = leaders[Math.floor(rng() * leaders.length)];
        return { winner, counts, tie: leaders.length > 1 };
    }
}
