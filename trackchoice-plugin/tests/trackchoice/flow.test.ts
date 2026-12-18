/**
 * End-to-end flow against a mocked TmForever server + mocked TMX:
 *   //trackchoice start -> candidates prepared -> EndChallenge -> UI -> votes -> reveal -> AddChallenge/ChooseNextChallenge
 *   -> loser files removed -> //trackchoice stop (ChatTime + jukebox restored).
 * Real Twing templates and the real TmForever manialink converter are used, and every
 * rendered page is written to tests/trackchoice/out/ for XML validation.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import EventEmitter from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { COLORS, PHRASE_RESULTS, RANDOM_RESULTS, raw } from "./fixtures";

const OUT = path.join(process.cwd(), "tests/trackchoice/out");
const IMG_PORT = 18000 + Math.floor(Math.random() * 1000);
function httpGet(p: string): Promise<{ status: number; type?: string; len: number }> {
    return new Promise((resolve, reject) => {
        http.get({ host: "127.0.0.1", port: IMG_PORT, path: p }, (res) => {
            let len = 0;
            res.on("data", (c) => (len += c.length));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, type: res.headers["content-type"], len }));
        }).on("error", reject);
    });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ mock TMX
const fetchLog: string[] = [];
let phraseResults: any[] = PHRASE_RESULTS;
let randomResults: any[] = RANDOM_RESULTS;
const gbxInfo = new Map<number, any>();
for (const r of [...PHRASE_RESULTS, ...RANDOM_RESULTS]) {
    const envName = { 1: "Snow", 2: "Speed", 3: "Rally", 4: "Island", 5: "Coast", 6: "Bay", 7: "Stadium", 8: "Highlands" }[r.Environment as number];
    gbxInfo.set(r.TrackId, { UId: r.UId, Name: r.TrackName, Environnement: envName, AuthorTime: r.AuthorTime });
}
function response(body: any, ok = true) {
    return {
        ok,
        status: ok ? 200 : 404,
        json: async () => body,
        arrayBuffer: async () => new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body)).buffer,
    };
}
(globalThis as any).fetch = async (url: string) => {
    fetchLog.push(url);
    const u = new URL(url);
    if (/^\/trackshow\/\d+\/image\/[01]$/.test(u.pathname)) {
        // TMX serves JPEGs
        return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(64).fill(7)]).buffer };
    }
    if (u.pathname.startsWith("/trackgbx/")) {
        const id = Number(u.pathname.split("/").pop());
        const info = gbxInfo.get(id);
        if (!info) return response("", false);
        return response(`FAKEGBX${JSON.stringify(info)}`.padEnd(200, " "));
    }
    if (u.pathname === "/api/meta/tags") {
        return response([
            { Id: 0, Name: "Race" },
            { Id: 2, Name: "Maze" },
            { Id: 3, Name: "Offroad" },
        ]);
    }
    if (u.pathname === "/api/tracks") {
        if (u.searchParams.get("fields") === "TrackId") return response({ More: true, Results: [{ TrackId: 7300170 }] });
        if (u.searchParams.get("name")) {
            // word search: never returns infix matches
            const words = u.searchParams.get("name")!.toLowerCase();
            const res = phraseResults.filter((r) => r.TrackName.toLowerCase().split(/[^a-z0-9]+/).includes(words));
            return response({ More: false, Results: res });
        }
        return response({ More: true, Results: randomResults });
    }
    return response({}, false);
};

// ------------------------------------------------------------------ mock tmc
const tracksDir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-tracks-"));
const events = new EventEmitter();
const calls: any[][] = [];
const sends: any[][] = [];
let flowState = 0;
const LOGINS = ["p1", "p2", "p3", "admin"];
const chats: { text: string; login?: any }[] = [];
const chatTime = { CurrentValue: 10000, NextValue: 10000 };
const maplist = new Map<string, any>([["uid_current", { UId: "uid_current", FileName: "Campaign/A01.Challenge.Gbx", Name: "A01" }]]);
const actions = new Map<string, { cb: any; data: any }>();
const shown = new Map<string, { recipient?: string; xml: string; template: string }>();
let uuid = 100;
let renderCount = 0;
const settings = new Map<string, any>();

const server = {
    events,
    packmask: "United",
    addListener(m: string, cb: any, obj: any) {
        const w = cb.bind(obj);
        w.listener = cb;
        events.addListener(m, w);
    },
    removeListener(m: string, cb: any) {
        events.removeListener(m, cb);
    },
    emit(m: string, ...a: any[]) {
        events.emit(m, ...a);
    },
    async call(method: string, ...args: any[]) {
        calls.push([method, ...args]);
        switch (method) {
            case "GetSystemInfo":
                return { PublishedIp: "203.0.113.7", Port: 2350, ServerLogin: "test" };
            case "GetChatTime":
                return { ...chatTime };
            case "SetChatTime":
                chatTime.NextValue = args[0];
                return true;
            case "GetChallengeInfo": {
                const file = path.join(tracksDir, args[0]);
                const txt = fs.readFileSync(file, "utf8");
                return JSON.parse(txt.replace("FAKEGBX", "").trim());
            }
            case "AddMap": {
                const info = JSON.parse(fs.readFileSync(path.join(tracksDir, args[0]), "utf8").replace("FAKEGBX", "").trim());
                maplist.set(info.UId, { ...info, FileName: args[0] });
                return true;
            }
            case "ChooseNextMap":
                return true;
            case "ManualFlowControlIsEnabled":
                return flowState;
            case "ManualFlowControlEnable":
                flowState = args[0] ? 1 : 0;
                return true;
            default:
                throw new Error(`unexpected call ${method}`);
        }
    },
    send(method: string, ...args: any[]) {
        sends.push([method, ...args]);
        if (method === "SendDisplayManialinkPageToLogin" && String(args[1]).includes("<frame")) {
            fs.writeFileSync(path.join(OUT, `${String(++renderCount).padStart(3, "0")}-timer.xml`), String(args[1]).replace(/^<\?xml[^>]*>\s*<manialinks>|<\/manialinks>$/g, ""));
        }
    },
};
const proceeds = () => sends.filter((c) => c[0] === "ManualFlowControlProceed").length;
const transition = (name: string) => events.emit("Trackmania.ManualFlowControlTransition", [name]);

let UiManagerClass: any;
const tmcMock: any = {
    game: { Name: "TmForever" },
    mapsPath: `${tracksDir}/`,
    server,
    admins: ["admin"],
    plugins: {} as Record<string, any>,
    storage: {},
    chat(text: string, login?: any) {
        chats.push({ text, login });
    },
    cli(t: any) {
        if (process.env.TC_VERBOSE) console.log("[cli]", t);
    },
    debug(t: any) {
        if (process.env.TC_VERBOSE) console.log("[debug]", t);
    },
    addCommand() {},
    players: { getAllLogins: () => LOGINS },
    removeCommand() {},
    settings: {
        colors: COLORS,
        register(key: string, def: any) {
            if (!settings.has(key)) settings.set(key, def);
        },
        get(key: string) {
            return settings.get(key);
        },
    },
    maps: {
        currentMap: { UId: "uid_current" },
        getMap: (uid: string) => maplist.get(uid),
        getMaplist: () => [...maplist.values()],
    },
    ui: {
        uuid: () => String(++uuid),
        addAction(cb: any, data: any) {
            const id = String(1000 + actions.size + Math.floor(Math.random() * 1e6));
            actions.set(id, { cb, data });
            return id;
        },
        removeAction(id: string) {
            actions.delete(id);
        },
        async displayManialink(ml: any) {
            const xml = new UiManagerClass().convert(await ml.render());
            renderCount++;
            shown.set(ml.id, { recipient: ml.recipient, xml, template: ml.template });
            fs.writeFileSync(path.join(OUT, `${renderCount.toString().padStart(3, "0")}-${path.basename(ml.template, ".xml.twig")}.xml`), xml);
        },
        async displayManialinks(mls: any[]) {
            for (const ml of mls) await this.displayManialink(ml);
        },
        convert(text: string) {
            return new UiManagerClass().convert(text);
        },
        async refreshManialink(ml: any) {
            return this.displayManialink(ml);
        },
        async hideManialink(ml: any) {
            shown.delete(ml.id);
        },
        async destroyManialink(ml: any) {
            shown.delete(ml.id);
            for (const id of Object.values(ml.actions ?? {})) actions.delete(id as string);
            ml.cleanReferences();
        },
    },
};
(globalThis as any).tmc = tmcMock;

// fake jukebox, registered like the real one
const jukebox = {
    queue: [{ UId: "x", Name: "wish" }],
    endRaceCalls: 0,
    async onEndRace() {
        this.endRaceCalls++;
    },
};
tmcMock.plugins.jukebox = jukebox;
server.addListener("Trackmania.EndMap", jukebox.onEndRace, jukebox);

const votePages = () => [...shown.values()].filter((s) => !s.template.endsWith("preload.xml.twig")).length;
const panelOf = (login: string) => [...shown.values()].find((s) => s.template.endsWith("panel.xml.twig") && s.recipient === login);
/** the timer strip is sent by login list (not via the UiManager): latest send for the running vote's timer */
const timerSends = (id = plugin.vote?.ui.timer.id) => sends.filter((c) => c[0] === "SendDisplayManialinkPageToLogin" && String(c[2]).includes(`id="${id}"`));
const lastTimer = (id?: string) => {
    const all = timerSends(id);
    return all.length ? { logins: String(all.at(-1)![1]), xml: String(all.at(-1)![2]) } : undefined;
};
const clickCard = async (login: string, card: number) => {
    assert.ok(panelOf(login), `panel visible for ${login}`);
    const a = actions.get(plugin.vote.actionIds[card]);
    assert.ok(a, `action for card ${card}`);
    await a.cb(login, a.data, []);
};
const jukeboxAttached = () => events.rawListeners("Trackmania.EndMap").some((l: any) => l.listener === jukebox.onEndRace);

let plugin: any;

before(async () => {
    fs.rmSync(OUT, { recursive: true, force: true });
    fs.mkdirSync(OUT, { recursive: true });
    UiManagerClass = (await import("../../core/uimanager")).default;
    const TrackChoice = (await import("../../userdata/plugins/trackchoice/index")).default;
    plugin = new TrackChoice();
    await plugin.onLoad();
    await plugin.onStart();
    // short timings for the test
    settings.set("trackchoice.voteSeconds", 3);
    settings.set("trackchoice.revealSeconds", 2);
    settings.set("trackchoice.showDelay", 0);
    settings.set("trackchoice.imagePort", IMG_PORT);
});

after(async () => {
    await plugin?.onUnload();
    fs.rmSync(tracksDir, { recursive: true, force: true });
});

test("start: ChatTime raised, jukebox held, candidates prepared from the phrase search only", async () => {
    await plugin.cmdTrackChoice("admin", ["start", "old"]);
    assert.ok(calls.some((c) => c[0] === "SetChatTime" && c[1] === 6500), "SetChatTime(6500)");
    assert.equal(plugin.savedChatTime, 10000);
    assert.equal(jukeboxAttached(), false, "jukebox EndMap listener detached");
    assert.equal(flowState, 1, "manual flow control enabled");
    assert.equal(plugin.flowControl, true);
    await plugin.preparing;
    const prepared = plugin.prepared;
    assert.equal(prepared.length, 3);
    for (const c of prepared) {
        assert.match(c.track.name.toLowerCase(), /old/);
        assert.deepEqual(c.track.tagNames, ["Maze", "Offroad"], "tag names resolved");
        assert.ok(c.track.authorTime >= 15000 && c.track.authorTime <= 45000, `${c.track.name} preferred AT`);
        assert.ok(fs.existsSync(path.join(tracksDir, c.file)), "file downloaded");
        // images are re-served by the plugin's own image server with a .jpg URL
        // priority: 1) TMX screenshot (image/1), 2) in-game thumbnail (image/0, drawn square), 3) tint
        const kind = c.track.hasImages ? "s" : "t";
        assert.equal(c.image, `http://203.0.113.7:${IMG_PORT}/trackchoice/tmuf_${c.track.id}_${kind}.jpg`);
        assert.equal(c.imageSquare, kind === "t");
        assert.ok(fetchLog.some((u) => u.endsWith(`/trackshow/${c.track.id}/image/${kind === "s" ? 1 : 0}`)), "image fetched");
        const r = await httpGet(new URL(c.image).pathname);
        assert.equal(r.status, 200);
        assert.equal(r.type, "image/jpeg");
        assert.ok(r.len > 0);
    }
    assert.ok(prepared.some((c: any) => !c.imageSquare), "screenshots are the default");
    // every client is made to download the images in advance (forced map skips)
    const pre = [...shown.values()].find((s) => s.template.endsWith("preload.xml.twig"))!;
    assert.ok(pre && pre.recipient === undefined, "public preload page");
    assert.deepEqual([...pre.xml.matchAll(/image="([^"]+)"/g)].map((m) => m[1]), prepared.map((c: any) => c.image));
    // enough preferred-AT phrase tracks in 4 environments: 3 different environments
    assert.equal(new Set(prepared.map((c: any) => c.track.environment)).size, 3, "three environments");
    // TMX queries carried the hard filters
    const q = fetchLog.find((u) => u.includes("name=old"))!;
    assert.match(q, /primarytype=0/);
    assert.match(q, /inunlimiter=0/);
    assert.match(q, /authortimemax=74999/);
    // the phrase fills the vote: no random samples, and one search page for the whole session
    assert.ok(!fetchLog.some((u) => u.includes("uploadedafter=")), "no random sample queries");
    assert.equal(fetchLog.filter((u) => u.includes("name=old")).length, 1, "phrase searched once");
});

test("restart of the map does not trigger a vote, transitions proceed", async () => {
    events.emit("Trackmania.EndMap", [[], { UId: "uid_current" }, false, false, true]);
    const p0 = proceeds();
    transition("Play -> Podium");
    transition("Podium -> Synchro");
    await sleep(50);
    assert.equal(proceeds(), p0 + 2, "nothing held");
    assert.equal(plugin.vote, null);
    assert.equal(plugin.prepared.length, 3, "candidates kept for the real map end");
});

test("full vote: locked votes, reveal, winner installed, losers cleaned, next map prepared", async () => {
    chatTime.CurrentValue = chatTime.NextValue; // new ChatTime is active from this map on
    const candidates = plugin.prepared.slice();
    events.emit("Trackmania.EndMap", [[], { UId: "uid_current" }, false, false, false]);
    const p0 = proceeds();
    transition("Play -> Podium"); // never held: the vote is shown on the podium
    await sleep(100);
    assert.equal(proceeds(), p0 + 1);
    assert.ok(plugin.vote, "vote running");
    assert.equal(jukebox.endRaceCalls, 0, "jukebox did not consume its queue");
    // one panel per player + one shared timer strip that no panel overlaps
    for (const l of LOGINS) assert.ok(panelOf(l), `panel for ${l}`);
    const timerId = plugin.vote.ui.timer.id;
    for (let i = 0; i < 40 && !lastTimer(timerId); i++) await sleep(50); // panels render first
    const t = lastTimer(timerId)!;
    assert.deepEqual(t.logins.split(",").sort(), [...LOGINS].sort(), "timer sent by login to every player");
    assert.ok(!sends.some((c) => c[0] === "SendDisplayManialinkPage" && String(c[1]).includes(`id="${timerId}"`)), "never a public broadcast");
    assert.match(t.xml, /3s/);
    assert.ok(chats.some((c) => c.text.includes("Jukebox wishes are on hold")));

    await clickCard("p1", 1);
    await clickCard("p2", 0);
    await clickCard("p2", 1); // changed their mind
    await clickCard("p3", 2);
    assert.deepEqual(plugin.vote.session.counts(), [0, 2, 1]);
    assert.ok(chats.some((c) => c.login === "p2" && c.text.includes("Vote changed to")));
    const voteButtons = (l: string) => (panelOf(l)!.xml.match(/\$o\$fffVOTE"/g) ?? []).length;
    for (const l of ["p1", "p2", "p3"]) {
        assert.match(panelOf(l)!.xml, /YOUR VOTE/, `${l} sees own vote`);
        assert.equal(voteButtons(l), 2, `${l}: can still switch to the other two`);
    }
    assert.doesNotMatch(panelOf("admin")!.xml, /YOUR VOTE/);
    assert.equal(voteButtons("admin"), 3, "admin has not voted: 3 buttons");
    assert.match(panelOf("admin")!.xml, /\$(0c0|fc0|f80|f33)(Beginner|Intermediate|Expert|Lunatic)/, "difficulty shown");
    // live counts: everyone's panel is refreshed with the next timer tick
    await sleep(1100);
    for (const l of LOGINS) {
        const xml = panelOf(l)!.xml;
        assert.match(xml, /\$fff2 votes"/, `${l} sees live counts`);
        assert.match(xml, /\$8880 votes"/);
        assert.match(xml, /\$fff1 vote"/);
    }
    // podium ends before the vote does: the transition is held, extending the podium
    transition("Podium -> Synchro");
    await sleep(50);
    assert.equal(proceeds(), p0 + 1, "Podium -> Synchro held while voting");

    await sleep(2300);
    const winner = candidates[1];
    assert.ok(calls.some((c) => c[0] === "AddMap" && c[1] === winner.file), "winner added");
    assert.ok(calls.some((c) => c[0] === "ChooseNextMap" && c[1] === winner.file), "winner chosen as next");
    const panelAfter = panelOf("p1")!;
    assert.match(panelAfter.xml, /2 votes/);
    assert.match(panelAfter.xml, /your vote/);
    assert.match(panelAfter.xml, /NEXT TRACK/);
    assert.match(lastTimer(timerId)!.xml, /loading in/);
    assert.equal(proceeds(), p0 + 1, "still held during the reveal");
    assert.ok(chats.some((c) => c.text.includes("Next track")));
    assert.ok(fs.existsSync(path.join(tracksDir, winner.file)), "winner file kept");
    for (const c of candidates) if (c !== winner) assert.equal(fs.existsSync(path.join(tracksDir, c.file)), false, `loser ${c.file} deleted`);

    await sleep(2200);
    assert.equal(plugin.vote, null, "UI closed after reveal");
    assert.equal(proceeds(), p0 + 2, "held transition released after the reveal");
    // the two losers are now penalised for the next votes, the winner is not
    for (const c of candidates) assert.equal(plugin.loserPenalty.factor(`tmuf:${c.track.id}`), c === winner ? 1 : 0.25);
    assert.equal(plugin.heldTransition, null);
    assert.equal(votePages(), 0, "all vote manialinks removed (the image preload page stays)");
    assert.equal(actions.size, 0, "all actions removed");
    assert.match(lastTimer(timerId)!.xml, new RegExp(`<manialink id="${timerId}"></manialink>`), "timer hidden by login");

    // next map starts: winner is now played and never offered again
    tmcMock.maps.currentMap = { UId: winner.uid };
    transition("Synchro -> Play");
    events.emit("Trackmania.BeginMap", [{ UId: winner.uid }]);
    await plugin.preparing;
    assert.equal(proceeds(), p0 + 3, "map start proceeds immediately");
    assert.equal(plugin.prepared.length, 3);
    assert.ok(!plugin.prepared.some((c: any) => c.uid === winner.uid), "winner not re-offered");
});

test("Cup mode (no podium between maps): the map change is held for the full vote", async () => {
    chatTime.CurrentValue = 6500;
    const chooses = calls.filter((c) => c[0] === "ChooseNextMap").length;
    // EndChallenge with MatchContinuesOnNextChallenge = true, then the server asks to leave the map
    events.emit("Trackmania.EndMap", [[], {}, false, true, false]);
    const p0 = proceeds();
    transition("Play -> Synchro");
    await sleep(400);
    assert.equal(proceeds(), p0, "held");
    assert.ok(plugin.vote, "vote runs although there is no podium");
    assert.equal(plugin.vote.duration, 3, "full vote, not shortened");
    await clickCard("p1", 0);
    await sleep(3200 + 2200);
    assert.equal(calls.filter((c) => c[0] === "ChooseNextMap").length, chooses + 1, "winner installed");
    assert.equal(proceeds(), p0 + 1, "released after the reveal");
    assert.equal(plugin.vote, null);
    events.emit("Trackmania.BeginMap", [{ UId: "uid_cup2" }]);
    await plugin.preparing;
});

test("a held transition is never kept forever", async () => {
    // EndChallenge arrives but no vote can start (no candidates) -> released immediately
    const saved = plugin.prepared;
    plugin.prepared = [];
    plugin.preparing = null;
    events.emit("Trackmania.EndMap", [[], {}, false, true, false]);
    const p0 = proceeds();
    transition("Play -> Synchro");
    await sleep(400);
    assert.equal(proceeds(), p0 + 1, "released when there is nothing to vote on");
    assert.equal(plugin.votePending, false);
    plugin.prepared = saved;
    events.emit("Trackmania.BeginMap", [{ UId: "uid_cup3" }]);
    await plugin.preparing;
});

test("without flow control, a short podium shortens the vote", async () => {
    settings.set("trackchoice.flowControl", false);
    await plugin.disableFlowControl();
    assert.equal(flowState, 0);
    chatTime.CurrentValue = 8000;
    events.emit("Trackmania.EndMap", [[], {}, false, false, false]);
    await sleep(100);
    assert.ok(plugin.vote, "vote running");
    assert.equal(plugin.vote.duration, 3); // 7 whole seconds of an 8s podium left - 3s reveal - 1s
    plugin.abortVote();
    chatTime.CurrentValue = chatTime.NextValue;
});

test("no podium at all: random pick without UI", async () => {
    events.emit("Trackmania.BeginMap", [{ UId: "uid_x" }]);
    await plugin.preparing;
    chatTime.CurrentValue = 0;
    const before = calls.filter((c) => c[0] === "ChooseNextMap").length;
    events.emit("Trackmania.EndMap", [[], {}, false, false, false]);
    await sleep(200);
    assert.equal(plugin.vote, null);
    assert.equal(calls.filter((c) => c[0] === "ChooseNextMap").length, before + 1);
    assert.ok(chats.some((c) => c.text.includes("randomly picked")));
    chatTime.CurrentValue = chatTime.NextValue;
});

test("without flow control, Cup mode falls back to a random pick", async () => {
    events.emit("Trackmania.BeginMap", [{ UId: "uid_y" }]);
    await plugin.preparing;
    const before = calls.filter((c) => c[0] === "ChooseNextMap").length;
    events.emit("Trackmania.EndMap", [[], {}, false, true, false]);
    await sleep(200);
    assert.equal(plugin.vote, null);
    assert.equal(calls.filter((c) => c[0] === "ChooseNextMap").length, before + 1);
    settings.set("trackchoice.flowControl", true);
    await plugin.enableFlowControl("admin");
    assert.equal(flowState, 1);
});

test("no phrase matches: falls back to random tracks", async () => {
    await plugin.cmdTrackChoice("admin", ["start", "zzzz", "tmuf"]);
    await plugin.preparing;
    assert.ok(plugin.prepared.length > 0);
    assert.ok(plugin.prepared.every((c: any) => c.track.name.startsWith("Random") || c.track.name === "COLD SHORE 2"));
    // random samples are fetched because the phrase can't fill a vote; they use upload-date windows,
    // never a made-up `after` id
    const r = fetchLog.findLast((u) => u.includes("uploadedafter="))!;
    assert.ok(r, "random sample query sent");
    assert.doesNotMatch(r, /[?&]after=/);
});

test("preview shows UI to the admin only and installs nothing", async () => {
    const before = calls.filter((c) => c[0] === "AddMap" || c[0] === "ChooseNextMap").length;
    await plugin.cmdTrackChoice("admin", ["preview"]);
    const panels = [...shown.values()].filter((s) => s.template.endsWith("panel.xml.twig"));
    assert.deepEqual(
        panels.map((p) => p.recipient),
        ["admin"],
    );
    assert.match(panels[0].xml, /PREVIEW/);
    assert.equal(lastTimer()!.logins, "admin");
    await sleep(5600);
    assert.equal(calls.filter((c) => c[0] === "AddMap" || c[0] === "ChooseNextMap").length, before);
    assert.equal(votePages(), 0);
});

test("panels are drawn again after the game downloads a vote image", async () => {
    await plugin.cmdTrackChoice("admin", ["preview"]);
    const vote = plugin.vote!;
    const img = vote.candidates.find((c: any) => c.image)!.image as string;
    const first = panelOf("admin")!.xml;
    assert.equal(vote.ui.refresh, 0);
    await httpGet(new URL(img).pathname); // "the game" fetches a card image
    await httpGet(new URL(img).pathname); // a second download in the same window shares the redraw
    await sleep(1800);
    assert.equal(vote.ui.refresh, 1, "one redraw 1.5 s after the download");
    assert.notEqual(panelOf("admin")!.xml, first, "the redrawn page differs, so the game rebuilds it");
    await sleep(1500);
    assert.equal(vote.ui.refresh, 1, "short vote: no fixed redraw near the reveal (it could overwrite the results)");
    await sleep(2600);
    assert.equal(votePages(), 0);
});

test("controller shutdown (SIGTERM / //shutdown) releases a held map change", async () => {
    assert.equal(plugin.flowControl, true);
    plugin.heldTransition = "Play -> Synchro";
    const p0 = proceeds();
    process.emit("SIGTERM" as any); // only our listener and node's default would run; node:test keeps running
    assert.equal(proceeds(), p0 + 1, "held transition proceeded");
    assert.deepEqual(sends.filter((c) => c[0] === "ManualFlowControlEnable").at(-1), ["ManualFlowControlEnable", false]);
    assert.equal(plugin.flowControl, false);
    // the test continues: take flow control again
    plugin.heldTransition = null;
    await plugin.enableFlowControl("admin");
    flowState = 1;
});

test("status names each candidate's image source", async () => {
    await plugin.cmdTrackChoice("admin", ["status"]);
    assert.ok(chats.some((c) => c.login === "admin" && /\((TMX screenshot|in-game thumbnail)\)/.test(c.text)), "status lists image source");
});

test("stop restores ChatTime and the jukebox", async () => {
    await plugin.cmdTrackChoice("admin", ["stop"]);
    assert.deepEqual(calls.filter((c) => c[0] === "SetChatTime").at(-1), ["SetChatTime", 10000]);
    assert.equal(jukeboxAttached(), true, "jukebox listener re-attached");
    assert.equal(flowState, 0, "manual flow control disabled");
    assert.ok(![...shown.values()].some((s) => s.template.endsWith("preload.xml.twig")), "preload page removed on stop");
    assert.equal(plugin.active, false);
    await assert.rejects(httpGet("/trackchoice/x.jpg"), "image server stopped");
    events.emit("Trackmania.EndMap", [[], {}, false, false, false]);
    await sleep(50);
    assert.equal(jukebox.endRaceCalls, 1, "jukebox works again");
    // prepared candidate files removed
    const left = fs.readdirSync(path.join(tracksDir, "tmx/trackchoice"));
    const inMaplist = [...maplist.values()].map((m) => path.basename(m.FileName));
    assert.deepEqual(
        left.filter((f) => !inMaplist.includes(f)),
        [],
    );
});

test("Nations-only server is limited to Stadium", async () => {
    server.packmask = "Stadium";
    assert.deepEqual(plugin.criteria().allowedEnvs, [7]);
    server.packmask = "United";
    void raw;
});
