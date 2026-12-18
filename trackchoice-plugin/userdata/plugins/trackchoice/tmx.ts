/**
 * Thin client for the TM1X exchange API (tmuf/tmnf/tmo/tms/tmn).
 *
 * All five TM1X sites expose the same v2 endpoint `/api/tracks` (see api.mania.exchange, method 43).
 *
 * Verified API quirks (Dec 2026):
 *  - The `name` filter is a word / word-prefix match, NOT an infix match ("old" finds "Old Town",
 *    but not "COLD SHORE"). Infix matching is therefore re-done client-side (see selector.ts).
 *  - The `environment` / `vehicle` filter values are 0-based indexes into /api/meta/vehicles,
 *    while the returned `Environment` / `Car` fields are 1-based (Snow=1 ... Stadium=7,
 *    Highlands=8, NewSnow=9). Every result is re-validated client-side, so if TMX ever changes
 *    the filter numbering we only lose efficiency, never correctness.
 *  - There is no random sort order, and `after=` only accepts an existing TrackId (a random id
 *    returns nothing). Random samples are therefore taken from random upload-date windows
 *    (`uploadedafter` / `uploadedbefore`), which work together with all other filters.
 */

export type SiteKey = "tmuf" | "tmnf" | "tmo" | "tms" | "tmn";

export const SITES: Record<SiteKey, { label: string; baseUrl: string; since: string }> = {
    tmuf: { label: "TMUF-X", baseUrl: "https://tmuf.exchange/", since: "2008-04-16" },
    tmnf: { label: "TMNF-X", baseUrl: "https://tmnf.exchange/", since: "2008-04-16" },
    tmo: { label: "TMO-X", baseUrl: "https://original.tm-exchange.com/", since: "2004-01-01" },
    tms: { label: "TMS-X", baseUrl: "https://sunrise.tm-exchange.com/", since: "2005-04-01" },
    tmn: { label: "TMN-X", baseUrl: "https://nations.tm-exchange.com/", since: "2006-01-01" },
};

/** A random [from, to) upload-date window between the site's start and now, as YYYY-MM-DD strings. */
export function randomDateWindow(site: SiteKey, days: number, rng: () => number = Math.random, now = Date.now()) {
    const start = Date.parse(SITES[site].since);
    const span = Math.max(0, now - start - days * 86_400_000);
    const from = new Date(start + Math.floor(rng() * span));
    const to = new Date(from.getTime() + days * 86_400_000);
    const fmt = (d: Date) => d.toISOString().slice(0, 10);
    return { from: fmt(from), to: fmt(to) };
}

export function parseSite(value: string | undefined): SiteKey | null {
    if (!value) return null;
    const v = value.toLowerCase().trim();
    if (v in SITES) return v as SiteKey;
    return null;
}

/** TMX output ids (1-based). */
export const ENV_NAMES: Record<number, string> = {
    1: "Snow",
    2: "Desert",
    3: "Rally",
    4: "Island",
    5: "Coast",
    6: "Bay",
    7: "Stadium",
    8: "Highlands",
    9: "NewSnow",
};
/** TM1X `Difficulty` values (enum "Map Difficulties", TMUF-X: 0..3). */
export const DIFFICULTY_NAMES = ["Beginner", "Intermediate", "Expert", "Lunatic"];

/** TMUF-X tag names (/api/meta/tags, Dec 2026) – fallback if the site's list can't be fetched. */
export const TMUF_TAGS: Record<number, string> = {
    0: "Race",
    1: "Stunt",
    2: "Maze",
    3: "Offroad",
    4: "Multilap",
    5: "FullSpeed",
    6: "LOL",
    7: "Tech",
    8: "SpeedTech",
    9: "RPG",
    10: "PressForward",
    11: "Trial",
    12: "Grass",
    13: "Story",
    14: "Nascar",
    15: "Speedfun",
    16: "Endurance",
    17: "Altered Nadeo",
    18: "Transitional",
};

/** The 7 environments / cars that ship with a vanilla TMUF client. */
export const VANILLA_IDS = [1, 2, 3, 4, 5, 6, 7];
export const STADIUM_ID = 7;

export type ImageKind = "thumbnail" | "screenshot";

export interface TmxTrack {
    site: SiteKey;
    id: number;
    name: string;
    uid: string;
    authorTime: number;
    environment: number;
    car: number;
    primaryType: number;
    unlimiterVersion: number | null;
    author: string;
    hasImages: boolean;
    hasThumbnail: boolean;
    /** 0 Beginner .. 3 Lunatic, null if unknown */
    difficulty: number | null;
    /** TMX tag ids (first one is the main style) */
    tags: number[];
    /** resolved tag names, filled in before display */
    tagNames?: string[];
}

export interface SearchQuery {
    name?: string;
    count?: number;
    /** paging cursor: must be a TrackId from a previous page */
    after?: number;
    /** YYYY-MM-DD upload window (used for random samples) */
    uploadedAfter?: string;
    uploadedBefore?: string;
    /** 1-based TMX environment ids to restrict to (only sent for TMUF, see header comment). */
    environments?: number[];
    maxAuthorTime?: number;
}

export interface SearchResult {
    tracks: TmxTrack[];
    more: boolean;
    lastId: number | null;
}

const FIELDS = [
    "TrackId",
    "TrackName",
    "UId",
    "AuthorTime",
    "Environment",
    "Car",
    "PrimaryType",
    "UnlimiterVersion",
    "Authors[]",
    "Uploader.Name",
    "Images[]",
    "HasThumbnail",
    "Difficulty",
    "Tags",
].join(",");

function fixName(name: string): string {
    // same BOM fix as the core tmx plugin
    if (name?.startsWith("ï»¿")) {
        return Buffer.from(name.replace("ï»¿", ""), "latin1").toString("utf-8");
    }
    return name ?? "";
}

export function normalizeTrack(site: SiteKey, raw: any): TmxTrack {
    return {
        site,
        id: Number(raw.TrackId),
        name: fixName(raw.TrackName ?? ""),
        uid: raw.UId ?? "",
        authorTime: Number(raw.AuthorTime ?? 0),
        environment: Number(raw.Environment ?? 0),
        car: Number(raw.Car ?? 0),
        primaryType: Number(raw.PrimaryType ?? -1),
        unlimiterVersion: raw.UnlimiterVersion ?? null,
        author: raw.Authors?.[0]?.User?.Name || raw.Uploader?.Name || "n/a",
        hasImages: Array.isArray(raw.Images) && raw.Images.length > 0,
        hasThumbnail: raw.HasThumbnail === true,
        difficulty: Number.isInteger(raw.Difficulty) ? raw.Difficulty : null,
        tags: Array.isArray(raw.Tags) ? raw.Tags.filter((t: any) => Number.isInteger(t)) : [],
    };
}

export type FetchLike = (
    url: string,
    init?: any,
) => Promise<{ ok: boolean; status: number; json(): Promise<any>; arrayBuffer(): Promise<ArrayBuffer> }>;

export default class TmxApi {
    readonly site: SiteKey;
    private fetchFn: FetchLike;
    timeoutMs = 8000;

    constructor(site: SiteKey, fetchFn?: FetchLike) {
        this.site = site;
        this.fetchFn = fetchFn ?? (globalThis.fetch as any);
    }

    get baseUrl(): string {
        return SITES[this.site].baseUrl;
    }

    buildSearchUrl(q: SearchQuery): string {
        const p = new URLSearchParams();
        p.set("fields", FIELDS);
        p.set("count", String(q.count ?? 100));
        p.set("primarytype", "0"); // Race
        p.set("inunlimiter", "0"); // vanilla, not built with TMUnlimiter
        if (q.name) p.set("name", q.name);
        if (q.after) p.set("after", String(q.after));
        if (q.uploadedAfter) p.set("uploadedafter", q.uploadedAfter);
        if (q.uploadedBefore) p.set("uploadedbefore", q.uploadedBefore);
        if (q.maxAuthorTime) p.set("authortimemax", String(q.maxAuthorTime - 1));
        if (this.site === "tmuf") {
            // filter values are 0-based (see header comment)
            const envs = (q.environments ?? VANILLA_IDS).map((e) => e - 1);
            p.set("environment", envs.join(","));
            p.set("vehicle", VANILLA_IDS.map((e) => e - 1).join(","));
        }
        return `${this.baseUrl}api/tracks?${p.toString()}`;
    }

    private async request(url: string): Promise<any> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
            const res = await this.fetchFn(url, {
                signal: controller.signal,
                keepalive: false,
                headers: { "User-Agent": "MINIcontrol-trackchoice" },
            });
            if (!res.ok) throw new Error(`TMX HTTP ${res.status}`);
            return res;
        } finally {
            clearTimeout(timer);
        }
    }

    async search(q: SearchQuery): Promise<SearchResult> {
        const res = await this.request(this.buildSearchUrl(q));
        const json = await res.json();
        const results: any[] = Array.isArray(json?.Results) ? json.Results : [];
        const tracks = results.map((r) => normalizeTrack(this.site, r)).filter((t) => Number.isFinite(t.id) && t.id > 0);
        return { tracks, more: json?.More === true, lastId: tracks.length ? tracks[tracks.length - 1].id : null };
    }

    async download(id: number): Promise<Buffer> {
        const res = await this.request(`${this.baseUrl}trackgbx/${id}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 100) throw new Error(`TMX download of ${id} returned ${buf.length} bytes`);
        return buf;
    }

    /**
     * Which TMX image to use. `image/0` is the in-game thumbnail stored in the track file (square,
     * 256x256, served the right way up by TMX); `image/1` is the first uploaded screenshot (4:3).
     * The preferred kind is used when the track has it, otherwise the other one.
     */
    imageChoice(track: TmxTrack, prefer: ImageKind = "thumbnail"): { url: string; kind: ImageKind } | null {
        const thumb = track.hasThumbnail ? { url: `${this.baseUrl}trackshow/${track.id}/image/0`, kind: "thumbnail" as const } : null;
        const shot = track.hasImages ? { url: `${this.baseUrl}trackshow/${track.id}/image/1`, kind: "screenshot" as const } : null;
        return prefer === "thumbnail" ? (thumb ?? shot) : (shot ?? thumb);
    }

    /**
     * Direct TMX URL. Only a fallback: TmForever clients can't load these URLs (https-only, no file
     * extension); the plugin re-serves the image through its own ImageProxy instead.
     */
    imageUrl(track: TmxTrack, forceHttp = true, prefer: ImageKind = "thumbnail"): string {
        let url = this.imageChoice(track, prefer)?.url ?? "";
        if (url && forceHttp) url = url.replace("https://", "http://");
        return url;
    }

    /** Downloads the preferred image. Returns null when the track has none. */
    async fetchImage(track: TmxTrack, prefer: ImageKind = "thumbnail"): Promise<{ buf: Buffer; kind: ImageKind } | null> {
        const choice = this.imageChoice(track, prefer);
        if (!choice) return null;
        const res = await this.request(choice.url);
        const buf = Buffer.from(await res.arrayBuffer());
        return buf.length > 0 ? { buf, kind: choice.kind } : null;
    }

    private static tagCache: Partial<Record<SiteKey, Record<number, string>>> = {};

    /** Tag id -> name for this site (fetched once per site, TMUF list as fallback). */
    async tagMap(): Promise<Record<number, string>> {
        const cached = TmxApi.tagCache[this.site];
        if (cached) return cached;
        try {
            const res = await this.request(`${this.baseUrl}api/meta/tags`);
            const json = await res.json();
            const map: Record<number, string> = {};
            for (const t of Array.isArray(json) ? json : []) if (Number.isInteger(t?.Id) && t?.Name) map[t.Id] = String(t.Name);
            if (Object.keys(map).length > 0) {
                TmxApi.tagCache[this.site] = map;
                return map;
            }
        } catch {
            // fall through to the static list
        }
        return TMUF_TAGS;
    }

    async tagNames(track: TmxTrack): Promise<string[]> {
        const map = await this.tagMap();
        return track.tags.map((id) => map[id]).filter((n): n is string => !!n);
    }

    pageUrl(track: TmxTrack): string {
        return `${this.baseUrl}trackshow/${track.id}`;
    }
}
