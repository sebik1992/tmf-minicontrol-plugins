import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CRITERIA, DEFAULT_WEIGHTS, hardReject, LoserPenalty, matchesPhrase, pickVote, TIERS, weightedIndex } from "../../userdata/plugins/trackchoice/selector";
import VoteSession from "../../userdata/plugins/trackchoice/vote";
import TmxApi, { normalizeTrack, parseSite, randomDateWindow } from "../../userdata/plugins/trackchoice/tmx";
import { buildPanelData, cardX, difficultyLabel, formatAuthorTime, LAYOUT } from "../../userdata/plugins/trackchoice/ui";
import { PHRASE_RESULTS, RANDOM_RESULTS, track } from "./fixtures";
import ImageProxy, { detectFormat } from "../../userdata/plugins/trackchoice/imageproxy";
import http from "node:http";

const noEx = () => ({ keys: new Set<string>(), uids: new Set<string>() });
const seq = (...vals: number[]) => {
    let i = 0;
    return () => vals[i++ % vals.length];
};
/** deterministic PRNG (mulberry32) for the statistical tests */
const seeded = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
/** share of runs in which `pred` holds for the first card */
function firstPickShare(tracks: any[], pred: (t: any) => boolean, runs = 6000, w = DEFAULT_WEIGHTS) {
    const rng = seeded(42);
    let hits = 0;
    for (let i = 0; i < runs; i++) if (pred(pickVote(tracks, "old", DEFAULT_CRITERIA, noEx(), rng, 1, w)[0].track)) hits++;
    return hits / runs;
}
const envsOf = (picks: { track: { environment: number } }[]) => picks.map((p) => p.track.environment);

test("phrase match is case-insensitive substring and ignores TM format codes", () => {
    assert.equal(matchesPhrase("COLD SHORE 2", "old"), true);
    assert.equal(matchesPhrase("$o$f00C$fffold Shore", "OLD"), true);
    assert.equal(matchesPhrase("Bay Run", "old"), false);
    assert.equal(matchesPhrase("anything", ""), true);
});

test("hard criteria", () => {
    const c = DEFAULT_CRITERIA;
    assert.equal(hardReject(track(1, "ok", 5, 30000), c, noEx()), null);
    assert.equal(hardReject(track(1, "x", 5, 75000), c, noEx()), "author time too long");
    assert.equal(hardReject(track(1, "x", 5, 74990), c, noEx()), null);
    assert.equal(hardReject(track(1, "x", 8, 30000), c, noEx()), "non-vanilla environment");
    assert.equal(hardReject(track(1, "x", 5, 30000, { car: 9 }), c, noEx()), "non-vanilla car");
    assert.equal(hardReject(track(1, "x", 5, 30000, { unlimiterVersion: 3 }), c, noEx()), "built with TMUnlimiter");
    assert.equal(hardReject(track(1, "x", 5, 30000, { primaryType: 1 }), c, noEx()), "not a Race track");
    assert.equal(hardReject(track(1, "x", 5, 0), c, noEx()), "no author time");
    assert.equal(hardReject(track(1, "x", 5, 30000), c, { keys: new Set(["tmuf:1"]), uids: new Set() }), "already played");
    assert.equal(hardReject(track(1, "x", 5, 30000), c, { keys: new Set(), uids: new Set(["uid_1"]) }), "already played");
    assert.equal(hardReject(track(1, "x", 5, 30000), { ...c, allowedEnvs: [7] }, noEx()), "environment not available on this server");
});

test("a vote: phrase tracks first, only hard-valid tracks, three different environments", () => {
    const tracks = [...PHRASE_RESULTS, ...RANDOM_RESULTS].map((r) => normalizeTrack("tmuf", r));
    for (let seed = 1; seed <= 50; seed++) {
        const vote = pickVote(tracks, "old", DEFAULT_CRITERIA, noEx(), seeded(seed));
        assert.equal(vote.length, 3);
        for (const p of vote) {
            assert.equal(hardReject(p.track, DEFAULT_CRITERIA, noEx()), null, p.track.name);
            assert.ok(TIERS[p.tier].phrase && matchesPhrase(p.track.name, "old"), p.track.name);
        }
        assert.equal(new Set(envsOf(vote)).size, 3, "three environments");
    }
});

test("three different environments: the best tier with a new environment, down through all tiers; a repeat only as last resort", () => {
    const bayStad = [
        track(1, "old bay a", 6, 30000),
        track(2, "old bay b", 6, 31000),
        track(3, "old bay c", 6, 32000),
        track(4, "old stad a", 7, 30000),
        track(5, "old stad b", 7, 31000),
    ];
    const randomIsland = track(6, "random island", 4, 30000);
    const relaxedCoast = track(7, "old coast relaxed", 5, 55000);
    const longCoast = track(8, "old coast long", 5, 70000);
    for (let seed = 1; seed <= 40; seed++) {
        // a Coast track one tier down (AT 10–60 s) beats a second Bay and the random Island
        const a = pickVote([...bayStad, randomIsland, relaxedCoast], "old", DEFAULT_CRITERIA, noEx(), seeded(seed));
        assert.deepEqual(new Set(envsOf(a)), new Set([5, 6, 7]));
        assert.equal(a.find((p) => p.track.id === 7)!.tier, 1);
        // two tiers down (1:10 Coast) still beats a second Bay, and comes before the random Island
        const far = pickVote([...bayStad, randomIsland, longCoast], "old", DEFAULT_CRITERIA, noEx(), seeded(seed));
        assert.deepEqual(envsOf(far).sort(), [5, 6, 7]);
        assert.equal(far.find((p) => p.track.id === 8)!.tier, 2);
        // no phrase track in a third environment: a random track (no phrase) beats a second Bay
        const b = pickVote([...bayStad, randomIsland], "old", DEFAULT_CRITERIA, noEx(), seeded(seed));
        assert.deepEqual(envsOf(b).sort(), [4, 6, 7]);
        assert.equal(b.find((p) => p.track.id === 6)!.tier, 3);
        // no third environment anywhere: Bay twice, never a second Stadium
        const c = pickVote(bayStad, "old", DEFAULT_CRITERIA, noEx(), seeded(seed));
        assert.deepEqual(envsOf(c).sort(), [6, 6, 7]);
    }
});

test("three different environments: 5 T1 Snow + 1 T1 Bay -> Snow, Bay and a T2 track from another environment", () => {
    const pool = [
        ...Array.from({ length: 5 }, (_, i) => track(100 + i, `old snow ${i}`, 1, 30000)),
        track(600, "old bay", 6, 30000),
        track(200, "old desert", 2, 55000), // T2 (AT 10–60 s)
        track(400, "old island", 4, 12000), // T2
    ];
    for (let seed = 1; seed <= 40; seed++) {
        const v = pickVote(pool, "old", DEFAULT_CRITERIA, noEx(), seeded(seed));
        assert.equal(new Set(envsOf(v)).size, 3, `seed ${seed}`);
        assert.ok(envsOf(v).includes(1) && envsOf(v).includes(6), `seed ${seed}`);
        assert.deepEqual(v.map((p) => p.tier).sort(), [0, 0, 1]);
    }
});

test("at most one Stadium per vote, unless only Stadium is left", () => {
    const stad = Array.from({ length: 20 }, (_, i) => track(100 + i, `old s${i}`, 7, 30000));
    // two other tracks in a worse tier (1:10) still beat a second Stadium
    const others = [track(1, "old c", 5, 70000), track(2, "old b", 6, 70000)];
    for (let seed = 1; seed <= 40; seed++) {
        const v = pickVote([...stad, ...others], "old", DEFAULT_CRITERIA, noEx(), seeded(seed));
        assert.deepEqual(envsOf(v).sort(), [5, 6, 7]);
    }
    // only one other track: the third card has to be a second Stadium
    const v = pickVote([...stad, others[0]], "old", DEFAULT_CRITERIA, noEx(), seeded(1));
    assert.deepEqual(envsOf(v).sort(), [5, 7, 7]);
    const nations = Array.from({ length: 5 }, (_, i) => track(200 + i, `old n${i}`, 7, 30000));
    assert.equal(pickVote(nations, "old", { ...DEFAULT_CRITERIA, allowedEnvs: [7] }, noEx(), seeded(1)).length, 3, "Nations server");
});

test("envPool 0: Stadium 3x less likely than each other environment, however many tracks it has", () => {
    const flat = { ...DEFAULT_WEIGHTS, envPool: 0 };
    const many = [...Array.from({ length: 9 }, (_, i) => track(10 + i, `old s${i}`, 7, 30000)), track(2, "old c", 5, 30000)];
    // (1/3) / (1/3 + 1) = 0.25 – the 9 Stadium tracks don't count more than 1
    const p = firstPickShare(many, (t) => t.environment === 7, 6000, flat);
    assert.ok(Math.abs(p - 0.25) < 0.02, `p=${p}`);
    const p1 = firstPickShare(many, (t) => t.environment === 7, 6000, { ...flat, stadium: 1 });
    assert.ok(Math.abs(p1 - 0.5) < 0.02, `no bias: p1=${p1}`);
    // all 7 environments: (1/3) / (6 + 1/3) ≈ 5 %
    const all = [1, 2, 3, 4, 5, 6, 7].flatMap((e) => Array.from({ length: e === 7 ? 30 : 2 }, (_, i) => track(e * 100 + i, `old ${e}/${i}`, e, 30000)));
    const p7 = firstPickShare(all, (t) => t.environment === 7, 6000, flat);
    assert.ok(Math.abs(p7 - 1 / 19) < 0.015, `p7=${p7}`);
});

/** the "ccp" tier-1 pool from TMUF-X (Dec 2026): Snow 10, Stadium 8, Bay 4, Coast 4, Rally 2, Desert 1, Island 1 */
const ccpPool = () =>
    Object.entries({ 1: 10, 7: 8, 6: 4, 5: 4, 3: 2, 2: 1, 4: 1 }).flatMap(([env, n]) =>
        Array.from({ length: n }, (_, i) => track(Number(env) * 100 + i, `ccp ${env}/${i}`, Number(env), 30000)),
    );
function firstPickShareP(tracks: any[], pred: (t: any) => boolean, w: any, runs = 20000) {
    const rng = seeded(7);
    let hits = 0;
    for (let i = 0; i < runs; i++) if (pred(pickVote(tracks, "ccp", DEFAULT_CRITERIA, noEx(), rng, 1, w)[0].track)) hits++;
    return hits / runs;
}

test("envPool: environment weight grows with its tracks (sqrt by default, plain sum = every track equal)", () => {
    const pool = ccpPool();
    const desert = (t: any) => t.id === 200; // the only Desert track
    const snow0 = (t: any) => t.id === 100; // one of 10 Snow tracks
    // old behaviour: the lone Desert track gets 1 / (6 + 1/3) ≈ 15.8 %
    assert.ok(Math.abs(firstPickShareP(pool, desert, { ...DEFAULT_WEIGHTS, envPool: 0 }) - 0.158) < 0.01);
    // sqrt: 1 / (√10 + √8/3 + 2 + 2 + √2 + 1 + 1) ≈ 8.7 %, a Snow track ≈ 2.7 %
    assert.ok(Math.abs(firstPickShareP(pool, desert, DEFAULT_WEIGHTS) - 0.087) < 0.008);
    assert.ok(Math.abs(firstPickShareP(pool, snow0, DEFAULT_WEIGHTS) - 0.0275) < 0.005);
    // plain sum: every non-Stadium track 1 / (22 + 8/3) ≈ 4.1 %
    const sum = { ...DEFAULT_WEIGHTS, envPool: 1 };
    assert.ok(Math.abs(firstPickShareP(pool, desert, sum) - 0.041) < 0.006);
    assert.ok(Math.abs(firstPickShareP(pool, snow0, sum) - 0.041) < 0.006);
});

test("envPool: a lone track that just lost also lowers its environment's chance", () => {
    const pool = ccpPool();
    const pen = new LoserPenalty(0.25, 4);
    pen.recordVote(["tmuf:200"]); // the lone Desert track lost
    const w = { ...DEFAULT_WEIGHTS, trackFactor: (t: any) => pen.factor(`tmuf:${t.id}`) };
    // sqrt: Desert weight √0.25 = 0.5 instead of 1 -> ≈ 4.5 %
    const p = firstPickShareP(pool, (t) => t.id === 200, w);
    assert.ok(Math.abs(p - 0.5 / (Math.sqrt(10) + Math.sqrt(8) / 3 + 4 + Math.sqrt(2) + 0.5 + 1)) < 0.006, `p=${p}`);
});

test("envPool: a vote still has three cards from three environments", () => {
    for (const envPool of [0, 0.5, 1]) {
        for (let seed = 1; seed <= 30; seed++) {
            const v = pickVote(ccpPool(), "ccp", DEFAULT_CRITERIA, noEx(), seeded(seed), 3, { ...DEFAULT_WEIGHTS, envPool });
            assert.equal(v.length, 3);
            assert.equal(new Set(envsOf(v)).size, 3);
        }
    }
});

test("recently non-selected tracks: penalty right after losing, wears off vote by vote", () => {
    const pen = new LoserPenalty(0.25, 4);
    pen.recordVote(["tmuf:1", "tmuf:2"]);
    assert.equal(pen.factor("tmuf:1"), 0.25);
    assert.equal(pen.factor("tmuf:3"), 1);
    pen.recordVote(["tmuf:3"]);
    assert.equal(pen.factor("tmuf:1"), 0.4375);
    assert.equal(pen.factor("tmuf:3"), 0.25);
    pen.recordVote([]);
    pen.recordVote([]);
    assert.equal(pen.factor("tmuf:1"), 0.8125);
    pen.recordVote(["tmuf:2"]); // lost again -> penalty restarts
    assert.equal(pen.factor("tmuf:1"), 1, "fully recovered after 4 votes");
    assert.equal(pen.factor("tmuf:2"), 0.25);
    assert.equal(pen.size, 2, "recovered entries are dropped");

    // effect on selection (same environment): a penalised track is picked 0.25/(0.25+1) = 20 % of the time
    const tracks = [track(1, "old a", 5, 30000), track(2, "old b", 5, 30000)];
    const fresh = new LoserPenalty(0.25, 4);
    fresh.recordVote(["tmuf:1"]);
    const p = firstPickShare(tracks, (t) => t.id === 1, 6000, { ...DEFAULT_WEIGHTS, trackFactor: (t) => fresh.factor(`tmuf:${t.id}`) });
    assert.ok(Math.abs(p - 0.2) < 0.02, `p=${p}`);
});

test("weighted draw basics", () => {
    assert.equal(weightedIndex([0, 0, 5], () => 0.5), 2);
    assert.equal(weightedIndex([1, 1], () => 0.99), 1);
    assert.equal(weightedIndex([0, 0], () => 0.6), 1, "all zero -> uniform");
});

test("no phrase matches at all -> random tracks that still pass hard rules", () => {
    const tracks = RANDOM_RESULTS.map((r) => normalizeTrack("tmuf", r));
    for (let seed = 1; seed <= 20; seed++) {
        const vote = pickVote(tracks, "zzzz", DEFAULT_CRITERIA, noEx(), seeded(seed));
        assert.equal(vote.length, 3);
        assert.ok(vote.every((p) => !TIERS[p.tier].phrase));
        // the 1:10 Snow track is the only one outside the preferred window: never needed here
        assert.ok(!vote.some((p) => p.track.name === "Random Snow"));
    }
});

test("played tracks are never re-offered", () => {
    const tracks = [track(1, "old a", 5, 30000), track(2, "old b", 6, 30000)];
    assert.equal(pickVote(tracks, "old", DEFAULT_CRITERIA, { keys: new Set(["tmuf:1"]), uids: new Set(["uid_2"]) }).length, 0);
});

test("vote: one vote per player, changeable until closed, counts, random tie-break", () => {
    const v = new VoteSession(["a", "b", "c"]);
    assert.equal(v.cast("p1", 2), "ok");
    assert.equal(v.cast("p1", 2), "same");
    assert.equal(v.cast("p1", 1), "changed");
    assert.equal(v.voteOf("p1"), 1);
    assert.equal(v.cast("p2", 5), "invalid");
    assert.equal(v.cast("p2", 0), "ok");
    assert.deepEqual(v.counts(), [1, 1, 0], "a changed vote counts once");
    assert.equal(v.totalVotes, 2);
    const r = v.close(() => 0.99);
    assert.equal(r.tie, true);
    assert.equal(r.winner, 1);
    assert.equal(v.cast("p3", 2), "closed");
    assert.equal(v.cast("p1", 0), "closed", "no changes after the timer");

    const empty = new VoteSession(["a", "b", "c"]).close(() => 0.5);
    assert.equal(empty.winner, 1);
    assert.deepEqual(empty.counts, [0, 0, 0]);
});

test("TMX url building: hard filters server side, 0-based env/vehicle for TMUF only", () => {
    const api = new TmxApi("tmuf");
    const url = new URL(api.buildSearchUrl({ name: "old", maxAuthorTime: 75000, environments: [1, 2, 3, 4, 5, 6, 7] }));
    assert.equal(url.origin, "https://tmuf.exchange");
    assert.equal(url.searchParams.get("primarytype"), "0");
    assert.equal(url.searchParams.get("inunlimiter"), "0");
    assert.equal(url.searchParams.get("authortimemax"), "74999");
    assert.equal(url.searchParams.get("environment"), "0,1,2,3,4,5,6");
    assert.equal(url.searchParams.get("vehicle"), "0,1,2,3,4,5,6");
    assert.ok(url.searchParams.get("fields")?.includes("UnlimiterVersion"));
    const tmo = new URL(new TmxApi("tmo").buildSearchUrl({ name: "x" }));
    assert.equal(tmo.origin, "https://original.tm-exchange.com");
    assert.equal(tmo.searchParams.get("environment"), null);
    assert.equal(parseSite("TMNF"), "tmnf");
    assert.equal(parseSite("foo"), null);
});

test("TMX image choice: in-game thumbnail by default, screenshot on request, each falls back to the other", () => {
    const api = new TmxApi("tmuf");
    const both = track(5, "x", 5, 1, { hasImages: true, hasThumbnail: true });
    assert.deepEqual(api.imageChoice(both), { url: "https://tmuf.exchange/trackshow/5/image/0", kind: "thumbnail" });
    assert.deepEqual(api.imageChoice(both, "screenshot"), { url: "https://tmuf.exchange/trackshow/5/image/1", kind: "screenshot" });
    assert.equal(api.imageChoice(track(5, "x", 5, 1, { hasThumbnail: false }))?.kind, "screenshot");
    assert.equal(api.imageChoice(track(5, "x", 5, 1, { hasImages: false }), "screenshot")?.kind, "thumbnail");
    assert.equal(api.imageChoice(track(5, "x", 5, 1, { hasImages: false, hasThumbnail: false })), null);
    assert.equal(api.imageUrl(both), "http://tmuf.exchange/trackshow/5/image/0");
});

test("square thumbnails are drawn square and centred, screenshots fill the 4:3 area", () => {
    const t = track(1, "a", 5, 30000);
    const [sq, wide] = buildPanelData(
        [
            { track: t, image: "http://x/a.jpg", imageSquare: true },
            { track: t, image: "http://x/b.jpg", imageSquare: false },
        ],
        "",
    ).cards;
    assert.equal(sq.imgW, LAYOUT.imgH);
    assert.equal(sq.imgX, 3 + (LAYOUT.imgW - LAYOUT.imgH) / 2);
    assert.equal(wide.imgW, LAYOUT.imgW);
    assert.equal(wide.imgX, 3);
});

test("ui helpers", () => {
    assert.equal(formatAuthorTime(37110), "0:37.11");
    assert.equal(formatAuthorTime(74999), "1:14.99");
    assert.equal(formatAuthorTime(62105), "1:02.10");
    assert.equal(cardX(0, 3), LAYOUT.pad);
    assert.equal(cardX(2, 3) + LAYOUT.cardW + LAYOUT.pad, LAYOUT.w);
    assert.equal(cardX(0, 1), (LAYOUT.w - LAYOUT.cardW) / 2);
});

test("random upload-date window stays inside the site's lifetime", () => {
    const now = Date.parse("2026-12-02");
    const lo = randomDateWindow("tmuf", 3, () => 0, now);
    assert.deepEqual(lo, { from: "2008-04-16", to: "2008-04-19" });
    const hi = randomDateWindow("tmuf", 3, () => 0.999999, now);
    assert.ok(hi.to <= "2026-12-02" && hi.from >= "2026-11-28", JSON.stringify(hi));
    const url = new URL(new TmxApi("tmuf").buildSearchUrl({ uploadedAfter: lo.from, uploadedBefore: lo.to }));
    assert.equal(url.searchParams.get("uploadedafter"), "2008-04-16");
    assert.equal(url.searchParams.get("uploadedbefore"), "2008-04-19");
    assert.equal(url.searchParams.get("after"), null);
});

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(50, 1)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(50, 2)]);
const WEBP = Buffer.from("RIFF\0\0\0\0WEBPVP8 ");

function get(port: number, p: string): Promise<{ status: number; type?: string; body: Buffer }> {
    return new Promise((resolve, reject) => {
        http.get({ host: "127.0.0.1", port, path: p }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, type: res.headers["content-type"], body: Buffer.concat(chunks) }));
        }).on("error", reject);
    });
}

test("image format detection", () => {
    assert.equal(detectFormat(JPEG), "jpg");
    assert.equal(detectFormat(PNG), "png");
    assert.equal(detectFormat(WEBP), "unsupported");
    assert.equal(detectFormat(Buffer.alloc(0)), "unsupported");
});

test("image proxy serves only registered images, with an image extension", async () => {
    const proxy = new ImageProxy(2);
    const port = await proxy.start(0, "127.0.0.1");
    try {
        assert.equal(proxy.register("tmuf_1", JPEG), "trackchoice/tmuf_1.jpg");
        assert.equal(proxy.register("tmuf_2", PNG), "trackchoice/tmuf_2.png");
        assert.equal(proxy.register("tmuf_3", WEBP), null);
        assert.equal(proxy.register("../etc", JPEG), null);

        const a = await get(port, "/trackchoice/tmuf_1.jpg");
        assert.equal(a.status, 200);
        assert.equal(a.type, "image/jpeg");
        assert.ok(a.body.equals(JPEG));
        assert.equal((await get(port, "/trackchoice/tmuf_2.png")).type, "image/png");
        assert.equal((await get(port, "/trackchoice/tmuf_1.png")).status, 404, "wrong extension");
        assert.equal((await get(port, "/trackchoice/tmuf_9.jpg")).status, 404, "unknown image");
        assert.equal((await get(port, "/etc/passwd")).status, 404);
        // bounded cache: oldest evicted
        proxy.register("tmuf_4", JPEG);
        assert.equal(proxy.has("tmuf_1"), false);
        assert.equal(proxy.has("tmuf_4"), true);
    } finally {
        await proxy.stop();
    }
    assert.equal(proxy.running, false);
});

test("draw: winner is always one of the leaders, each leader can win", () => {
    const winners = new Set<number>();
    for (let i = 0; i < 50; i++) {
        const v = new VoteSession(["a", "b", "c"]);
        v.cast("p1", 0);
        v.cast("p2", 2);
        v.cast("p3", 0);
        v.cast("p4", 2);
        v.cast("p5", 1);
        const r = v.close(() => i / 50);
        assert.equal(r.tie, true);
        assert.ok(r.winner === 0 || r.winner === 2, `winner ${r.winner}`);
        winners.add(r.winner);
    }
    assert.deepEqual([...winners].sort(), [0, 2]);
    const clear = new VoteSession(["a", "b"]);
    clear.cast("p1", 1);
    assert.deepEqual(clear.close(() => 0), { winner: 1, counts: [0, 1], tie: false });
});

test("difficulty labels and VOTE-button state", () => {
    assert.equal(difficultyLabel(0), "$0c0Beginner");
    assert.equal(difficultyLabel(3), "$f33Lunatic");
    assert.equal(difficultyLabel(null), "");
    assert.equal(difficultyLabel(9), "");
    const cards = [{ track: track(1, "a", 5, 30000, { difficulty: 2 }), image: "" }];
    assert.equal(buildPanelData(cards, "").voted, false);
    assert.equal(buildPanelData(cards, "", { myVote: 0 }).voted, true);
    assert.equal(buildPanelData(cards, "").cards[0].difficulty, "$f80Expert");
    // live counts only while voting; environment tint for cards without an image
    assert.equal(buildPanelData(cards, "", { live: true, counts: [4] }).cards[0].votesLabel, "4 votes");
    assert.equal(buildPanelData(cards, "", { live: true }).live, true);
    assert.equal(buildPanelData(cards, "", { live: true, revealed: true }).live, false);
    const tint = (env: number) => buildPanelData([{ track: track(1, "a", env, 30000), image: "" }], "").cards[0].tint;
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(tint), ["eee", "e72", "253", "dc2", "773", "136", "777"]);
    const tagged = [{ track: track(1, "a", 5, 30000, { tagNames: ["Maze", "Offroad"] }), image: "" }];
    assert.equal(buildPanelData(tagged, "").cards[0].tags, "Maze/Offroad");
    assert.equal(buildPanelData(cards, "").cards[0].tags, "");
});

/** minimal JPEG header: SOI, APP0, SOFn with the given marker and size */
test("image proxy tells the plugin which image it served", async () => {
    const proxy = new ImageProxy();
    const port = await proxy.start(0, "127.0.0.1");
    const served: string[] = [];
    proxy.onServed = (key) => served.push(key);
    try {
        proxy.register("k1", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
        await get(port, "/trackchoice/k1.jpg");
        await get(port, "/trackchoice/nope.jpg");
        assert.deepEqual(served, ["k1"], "only images actually served");
    } finally {
        await proxy.stop();
    }
});
