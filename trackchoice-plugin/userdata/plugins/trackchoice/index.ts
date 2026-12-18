import fs from "node:fs";
import path from "node:path";
import Plugin from "@core/plugins";
import Manialink from "@core/ui/manialink";
import { htmlEntities, sleep } from "@core/utils";
import ImageProxy from "./imageproxy";
import { type Criteria, DEFAULT_ENV_POOL, type Exclusions, LoserPenalty, eligibleTracks, matchesPhrase, pickNext, trackKey } from "./selector";
import TmxApi, { type ImageKind, SITES, STADIUM_ID, VANILLA_IDS, parseSite, randomDateWindow, type SiteKey, type TmxTrack } from "./tmx";
import { type BuildOptions, type CardInput, buildPanelData, buildTimerData } from "./ui";
import VoteSession from "./vote";

const TPL = "userdata/plugins/trackchoice/";
const TRACK_DIR = "tmx/trackchoice/";
/** Environnement names as reported by GetChallengeInfo for the 7 vanilla TMUF environments. */
const VANILLA_GBX_ENVS = ["stadium", "bay", "coast", "desert", "speed", "island", "rally", "snow", "alpine"];
/** tracks tried (downloaded and checked) per vote at most, so broken tracks can't cause a download storm */
const MAX_ATTEMPTS = 10;
const PREPARE_WAIT_MS = 8000;
/** size of a random upload-date window (later TMUF-X years have only a few uploads per day) */
const RANDOM_WINDOW_DAYS = 7;

interface Candidate {
    track: TmxTrack;
    /** path relative to the server's Tracks directory */
    file: string;
    uid: string;
    image: string;
    /** the image is the square in-game thumbnail */
    imageSquare: boolean;
    /** true when the file was already in the server maplist (we must not delete it) */
    preexisting: boolean;
}

/** TMX phrase search results, kept for the whole session (per site + phrase) */
interface PoolCache {
    key: string;
    tracks: TmxTrack[];
    /** where the next search page starts, and whether TMX has more */
    after: number | undefined;
    more: boolean;
}

/**
 * Manialinks of one running vote (or admin preview): a panel per player (cards + their own vote mark)
 * and one shared timer strip. The pages never overlap, because TmForever's stacking of separate pages
 * is unreliable (an overlapping timer page was invisible on a live server).
 */
class VoteUi {
    timer: Manialink;
    panels = new Map<string, Manialink>();
    /** undefined = everyone */
    readonly recipient: string | undefined;
    panelOptions: (login: string) => BuildOptions = () => ({});
    cards: CardInput[] = [];
    subtitle = "";
    /**
     * Bumped by redraw(). Live test: the game downloads a new image when a page first shows it but
     * leaves the box empty; the same image shows once the page is sent again (or was cached before).
     * The counter makes each redraw a different page, so the game really rebuilds it.
     */
    refresh = 0;
    private destroyed = false;
    private pending = new Set<Promise<void>>();

    constructor(recipient: string | undefined) {
        this.recipient = recipient;
        this.timer = new Manialink(recipient);
        this.timer.template = `${TPL}timer.xml.twig`;
        this.timer.canHide = false;
    }

    audience(): string[] {
        return this.recipient !== undefined ? [this.recipient] : tmc.players.getAllLogins();
    }

    /**
     * Sends manialinks and tracks the in-flight render. Manialink.display() does not await the send, and
     * a render finishing after destroy() would re-show a page whose recipient was wiped.
     */
    private async track(p: Promise<void>) {
        this.pending.add(p);
        try {
            await p;
        } finally {
            this.pending.delete(p);
        }
    }

    private panelFor(login: string): Manialink {
        let ml = this.panels.get(login);
        if (!ml) {
            ml = new Manialink(login);
            ml.template = `${TPL}panel.xml.twig`;
            ml.canHide = false;
            this.panels.set(login, ml);
        }
        ml.data = { ...buildPanelData(this.cards, this.subtitle, { escape: htmlEntities, ...this.panelOptions(login) }), refresh: this.refresh };
        return ml;
    }

    /** logins the timer strip was sent to (so it can be hidden for exactly them) */
    private timerLogins = new Set<string>();

    /**
     * The timer strip is sent to every player *by login* (SendDisplayManialinkPageToLogin with a
     * login list), never as a public broadcast: while the game is held by manual flow control
     * (Cup map change) public SendDisplayManialinkPage updates did not reach players, while
     * per-login pages (the vote panels) kept updating.
     */
    async showTimer() {
        if (this.destroyed) return;
        const logins = this.audience();
        if (logins.length === 0) return;
        await this.track(
            (async () => {
                const xml = `<?xml version="1.0" encoding="UTF-8"?><manialinks>${tmc.ui.convert(await this.timer.render())}</manialinks>`;
                if (this.destroyed) return;
                tmc.server.send("SendDisplayManialinkPageToLogin", logins.join(","), xml, 0, false);
                for (const l of logins) this.timerLogins.add(l);
            })(),
        );
    }

    private hideTimer() {
        const logins = new Set([...this.timerLogins, ...this.audience()]);
        this.timerLogins.clear();
        if (logins.size === 0) return;
        const xml = `<?xml version="1.0" encoding="UTF-8"?><manialinks><manialink id="${this.timer.id}"></manialink></manialinks>`;
        tmc.server.send("SendDisplayManialinkPageToLogin", [...logins].join(","), xml, 0, false);
    }

    /**
     * Panel sends run one after another: a redraw started just before the reveal must not be sent
     * after the results page and overwrite it.
     */
    private queue: Promise<void> = Promise.resolve();
    private enqueue(job: () => Promise<void>): Promise<void> {
        const run = this.queue.then(async () => {
            if (!this.destroyed) await job();
        });
        this.queue = run.catch(() => {});
        return this.track(run);
    }

    async showPanel(login: string) {
        if (this.destroyed) return;
        if (this.recipient !== undefined && login !== this.recipient) return;
        await this.enqueue(() => tmc.ui.displayManialink(this.panelFor(login)));
    }

    async showAllPanels() {
        if (this.destroyed) return;
        await this.enqueue(() => tmc.ui.displayManialinks(this.audience().map((login) => this.panelFor(login))));
    }

    /** re-sends all panels as a changed page so freshly downloaded images get drawn */
    async redraw() {
        if (this.destroyed) return;
        this.refresh++;
        await this.showAllPanels();
    }

    /** the core already destroyed this player's manialinks */
    forget(login: string) {
        this.panels.delete(login);
    }

    async destroy() {
        this.destroyed = true;
        await Promise.allSettled([...this.pending]);
        for (const ml of this.panels.values()) ml.destroy();
        this.panels.clear();
        this.hideTimer(); // not registered with the UiManager, so hidden by login here
    }
}

interface RunningVote {
    session: VoteSession<Candidate>;
    ui: VoteUi;
    candidates: Candidate[];
    preview: boolean;
    endsAt: number;
    duration: number;
    interval: NodeJS.Timeout | null;
    timeouts: NodeJS.Timeout[];
    /** vote button actions, shared by all panels (not owned by any one manialink) */
    actionIds: string[];
    /** a vote changed since the panels were last sent: re-send them with the next timer tick */
    countsDirty: boolean;
    /** pending panel redraw after the game downloaded a candidate image */
    redrawTimer: NodeJS.Timeout | null;
    revealed: boolean;
    counts: number[];
    winner: number;
}

export default class TrackChoice extends Plugin {
    static depends: string[] = ["game:TmForever"];

    active = false;
    phrase = "";
    site: SiteKey = "tmuf";
    api: TmxApi = new TmxApi("tmuf");

    /** RAM only – reset when the controller restarts. */
    playedKeys = new Set<string>();
    playedUids = new Set<string>();
    /** tracks whose file failed validation this session */
    rejectedKeys = new Set<string>();

    pool: PoolCache | null = null;

    prepared: Candidate[] = [];
    preparing: Promise<void> | null = null;
    prepareToken = 0;

    vote: RunningVote | null = null;
    pendingStart: NodeJS.Timeout | null = null;
    pendingCandidates: Candidate[] = [];
    savedChatTime: number | null = null;
    heldJukebox: any = null;

    /** manual flow control (enabled by this plugin) */
    flowControl = false;
    heldTransition: string | null = null;
    holdTimer: NodeJS.Timeout | null = null;
    /** EndChallenge of the current map arrived */
    endSeen = false;
    /** a vote for the finished map is pending/running – hold the map change */
    votePending = false;
    seenTransitions = new Set<string>();
    /** tiny public page that makes every client download the next vote's images in advance */
    preload: Manialink | null = null;

    /** recently offered-but-not-chosen tracks are less likely for a few votes (RAM only) */
    loserPenalty = new LoserPenalty();
    private exitHandler = () => this.emergencyRelease();

    /** re-serves TMX screenshots over plain http with a .jpg/.png URL (TmForever can't load TMX URLs) */
    imageProxy = new ImageProxy();
    imageBaseUrl = "";

    // ------------------------------------------------------------------ lifecycle

    async onLoad() {
        const reapply = async () => {
            if (this.active) await this.applyChatTime();
        };
        tmc.settings.register("trackchoice.voteSeconds", 15, reapply, "TrackChoice: vote duration (s)");
        tmc.settings.register("trackchoice.revealSeconds", 5, reapply, "TrackChoice: results shown before the switch (s)");
        tmc.settings.register("trackchoice.showDelay", 2, reapply, "TrackChoice: delay after the podium starts before the vote shows (s)");
        tmc.settings.register("trackchoice.maxAuthorTime", 75, null, "TrackChoice: hard max author time, exclusive (s)");
        tmc.settings.register("trackchoice.preferredMin", 15, null, "TrackChoice: preferred author time min (s)");
        tmc.settings.register("trackchoice.preferredMax", 45, null, "TrackChoice: preferred author time max (s)");
        tmc.settings.register("trackchoice.relaxedMin", 10, null, "TrackChoice: relaxed author time min (s)");
        tmc.settings.register("trackchoice.relaxedMax", 60, null, "TrackChoice: relaxed author time max (s)");
        tmc.settings.register("trackchoice.searchPages", 5, null, "TrackChoice: TMX search pages (100 tracks) fetched for a phrase – again only when the phrase runs out");
        tmc.settings.register(
            "trackchoice.randomPages",
            3,
            null,
            "TrackChoice: random TMX samples (upload-date windows) fetched when the phrase can't fill a vote",
        );
        const restartImages = async () => {
            if (this.active) await this.startImageProxy(undefined, true);
        };
        tmc.settings.register(
            "trackchoice.imagePort",
            8077,
            restartImages,
            "TrackChoice: TCP port of the built-in image server for thumbnails (0 = no thumbnails)",
        );
        tmc.settings.register(
            "trackchoice.imageSource",
            "screenshot",
            null,
            "TrackChoice: card image – screenshot (TMX image, default) or thumbnail (in-game track thumbnail); falls back to the other, then to the environment tint",
        );
        tmc.settings.register(
            "trackchoice.imageUrl",
            "",
            restartImages,
            "TrackChoice: public base URL players use for thumbnails, e.g. http://1.2.3.4:8077/ (empty = server's published IP + port)",
        );

        tmc.settings.register(
            "trackchoice.stadiumBias",
            3,
            null,
            "TrackChoice: the Stadium environment is this many times less likely than each other environment (1 = no bias)",
        );
        tmc.settings.register(
            "trackchoice.envPoolWeight",
            DEFAULT_ENV_POOL,
            null,
            "TrackChoice: how much an environment's chance grows with its number of tracks (0 = all environments equal, 0.5 = square root, 1 = every track equally likely)",
        );
        tmc.settings.register(
            "trackchoice.loserPenalty",
            0.25,
            null,
            "TrackChoice: weight of a track right after it lost a vote (0..1, 1 = no penalty)",
        );
        tmc.settings.register("trackchoice.loserRecovery", 4, null, "TrackChoice: votes until a losing track's penalty has fully worn off");
        tmc.settings.register(
            "trackchoice.flowControl",
            true,
            null,
            "TrackChoice: hold the map change (manual flow control) until the vote is done – needed for Cup mode",
        );

        tmc.addCommand(
            "//trackchoice",
            this.cmdTrackChoice.bind(this),
            "Track choice vote: start <name> [tmuf|tmnf|tmo|tms|tmn] | stop | status | preview",
        );
        tmc.server.addListener("Trackmania.BeginMap", this.onBeginMap, this);
        tmc.server.addListener("Trackmania.EndMap", this.onEndMap, this);
        tmc.server.addListener("Trackmania.ManualFlowControlTransition", this.onFlowTransition, this);
        tmc.server.addListener("TMC.PlayerConnect", this.onPlayerConnect, this);
        tmc.server.addListener("TMC.PlayerDisconnect", this.onPlayerDisconnect, this);
    }

    async onStart() {
        const uid = tmc.maps.currentMap?.UId;
        if (uid) this.playedUids.add(uid);
        process.on("SIGINT", this.exitHandler);
        process.on("SIGTERM", this.exitHandler);
        process.on("exit", this.exitHandler);
        await this.checkStaleFlowControl();
    }

    /**
     * A controller that dies while it owns manual flow control can leave the dedicated server owning a
     * "foreign" flow control (reported on tm-forum: "Flow already manually controlled by an other
     * controller", fixed only by restarting the server). Detect it at startup and say so loudly.
     */
    async checkStaleFlowControl() {
        try {
            const state = Number(await tmc.server.call("ManualFlowControlIsEnabled"));
            if (state === 2) {
                tmc.cli("¤error¤[trackchoice] manual flow control is owned by another (possibly dead) connection.");
                tmc.cli("¤error¤[trackchoice] If the server hangs between maps, restart the dedicated server.");
                try {
                    await tmc.server.call("ManualFlowControlProceed");
                } catch {
                    // only the owner may proceed
                }
            }
        } catch (e: any) {
            tmc.debug(`[trackchoice] ManualFlowControlIsEnabled failed: ${e.message}`);
        }
    }

    /**
     * MINIcontrol exits on SIGINT/SIGTERM/`//shutdown` without unloading plugins. Release the game
     * flow synchronously (socket writes) so the server is never left waiting for a dead controller.
     */
    emergencyRelease() {
        if (!this.flowControl) return;
        this.flowControl = false;
        try {
            if (this.heldTransition) tmc.server.send("ManualFlowControlProceed");
            tmc.server.send("ManualFlowControlEnable", false);
            if (this.savedChatTime !== null) tmc.server.send("SetChatTime", this.savedChatTime);
        } catch {
            // exiting anyway
        }
    }

    async onUnload() {
        process.off("SIGINT", this.exitHandler);
        process.off("SIGTERM", this.exitHandler);
        process.off("exit", this.exitHandler);
        await this.stop(true);
        tmc.server.removeListener("Trackmania.BeginMap", this.onBeginMap);
        tmc.server.removeListener("Trackmania.EndMap", this.onEndMap);
        tmc.server.removeListener("Trackmania.ManualFlowControlTransition", this.onFlowTransition);
        tmc.server.removeListener("TMC.PlayerConnect", this.onPlayerConnect);
        tmc.server.removeListener("TMC.PlayerDisconnect", this.onPlayerDisconnect);
        tmc.removeCommand("//trackchoice");
    }

    // ------------------------------------------------------------------ commands

    async cmdTrackChoice(login: string, args: string[]) {
        const sub = (args[0] ?? "").toLowerCase();
        switch (sub) {
            case "start":
                return this.cmdStart(login, args.slice(1));
            case "stop":
                if (!this.active) return tmc.chat("¤info¤Track choice is not running.", login);
                await this.stop(false);
                return;
            case "status":
                return this.cmdStatus(login);
            case "preview":
                return this.cmdPreview(login);
            default:
                tmc.chat(
                    "¤info¤Usage: ¤cmd¤//trackchoice start ¤white¤<name> [tmuf|tmnf|tmo|tms|tmn]¤info¤, ¤cmd¤//trackchoice stop¤info¤, ¤cmd¤status¤info¤, ¤cmd¤preview",
                    login,
                );
                tmc.chat('¤info¤Use ¤white¤* ¤info¤as name for no phrase; quote names with spaces: ¤white¤"cold shore"', login);
        }
    }

    async cmdStart(login: string, args: string[]) {
        if (args.length === 0) {
            tmc.chat("¤error¤Usage: ¤cmd¤//trackchoice start ¤white¤<name> [tmuf|tmnf|tmo|tms|tmn]", login);
            return;
        }
        let site: SiteKey = "tmuf";
        let nameArgs = args;
        if (args.length > 1) {
            const maybeSite = parseSite(args[args.length - 1]);
            if (maybeSite) {
                site = maybeSite;
                nameArgs = args.slice(0, -1);
            }
        }
        let phrase = nameArgs.join(" ").trim();
        if (phrase === "*") phrase = "";

        const changed = phrase.toLowerCase() !== this.phrase.toLowerCase() || site !== this.site;
        this.phrase = phrase;
        this.site = site;
        this.api = new TmxApi(site);
        if (changed) {
            this.pool = null;
            await this.discardPrepared();
        }
        const wasActive = this.active;
        this.active = true;
        this.holdJukebox();
        await this.applyChatTime();
        await this.startImageProxy(login, false);
        await this.enableFlowControl(login);

        if (!this.serverHasUnited() && site !== "tmnf" && site !== "tmn") {
            tmc.chat("¤warning¤This server has no United pack – only Stadium tracks will be offered.", login);
        }
        tmc.chat(
            `¤info¤Track choice ${wasActive ? "updated" : "started"}: phrase ¤white¤${phrase ? htmlEntities(phrase) : "(any)"} ¤info¤from ¤white¤${SITES[site].label}¤info¤. Vote for the next track at the end of each map!`,
        );
        if (changed || this.prepared.length === 0) this.startPreparing();
    }

    async cmdStatus(login: string) {
        const state = this.active ? "¤success¤running" : "¤error¤stopped";
        tmc.chat(
            `¤info¤Track choice: ${state}¤info¤, phrase ¤white¤${this.phrase ? htmlEntities(this.phrase) : "(any)"}¤info¤, site ¤white¤${SITES[this.site].label}¤info¤, phrase pool ¤white¤${this.pool?.tracks.length ?? 0}¤info¤, prepared ¤white¤${this.prepared.length}¤info¤${this.preparing ? " (preparing…)" : ""}, played this session ¤white¤${this.playedUids.size}`,
            login,
        );
        tmc.chat(
            `¤info¤Thumbnails: ${this.imageProxy.running ? `¤white¤${this.imageBaseUrl || "(no public URL!)"}` : "¤error¤image server not running"}`,
            login,
        );
        for (const c of this.prepared) {
            tmc.chat(`¤gray¤ - ${htmlEntities(c.track.name)} (${SITES[c.track.site].label} #${c.track.id}) ${this.describeImage(c)}`, login);
        }
    }

    /** Shows the vote UI to the calling admin only, with the prepared candidates. Nothing is installed. */
    async cmdPreview(login: string) {
        if (this.vote) {
            tmc.chat("¤error¤A vote is already running.", login);
            return;
        }
        if (this.prepared.length === 0) {
            if (!this.preparing) this.startPreparing();
            tmc.chat("¤info¤Preparing candidates from TMX, please wait…", login);
            await this.waitForPrepared();
        }
        if (this.prepared.length === 0) {
            tmc.chat("¤error¤No eligible tracks found. Check ¤cmd¤//trackchoice status", login);
            return;
        }
        await this.startVote(
            this.prepared.slice(),
            tmc.settings.get("trackchoice.voteSeconds"),
            tmc.settings.get("trackchoice.revealSeconds"),
            login,
        );
    }

    // ------------------------------------------------------------------ start / stop

    async stop(silent: boolean) {
        const wasActive = this.active;
        this.active = false;
        this.prepareToken++;
        this.abortVote();
        this.votePending = false;
        await this.disableFlowControl();
        await this.discardPrepared();
        await this.restoreChatTime();
        this.releaseJukebox();
        this.preload?.destroy();
        this.preload = null;
        await this.imageProxy.stop();
        this.imageBaseUrl = "";
        if (wasActive && !silent) tmc.chat("¤info¤Track choice stopped. Normal map rotation (and jukebox) resumes.");
    }

    // ------------------------------------------------------------------ server events

    async onBeginMap(data: any) {
        const map = data?.[0];
        if (map?.UId) this.playedUids.add(map.UId);
        this.endSeen = false;
        if (this.vote && !this.vote.preview) {
            // podium ended before the vote finished – nothing was installed, regular rotation took over
            tmc.cli("¤error¤[trackchoice] map changed while a vote was running – vote aborted");
            this.abortVote();
        }
        if (this.pendingStart) this.abortVote();
        this.votePending = false;
        this.releaseHold("new map");
        if (!this.active) return;
        this.holdJukebox();
        this.startPreparing();
    }

    async onEndMap(data: any) {
        // must stay synchronous up to here: a flow transition may arrive right after EndChallenge
        this.endSeen = true;
        if (!this.active) return;
        // TmForever EndChallenge: [Rankings, Challenge, WasWarmUp, MatchContinuesOnNextChallenge, RestartChallenge]
        if (data?.[4] === true) {
            tmc.debug("[trackchoice] map restart – no vote");
            return;
        }
        if (this.vote && !this.vote.preview) return;
        if (this.vote?.preview) this.abortVote();
        this.votePending = true;
        const podiumStart = Date.now();
        /** no podium between maps (Cup mode) – only manual flow control gives us time */
        const noPodium = data?.[3] === true;

        const jb = tmc.plugins.jukebox as any;
        if (jb?.queue?.length > 0) {
            tmc.chat("¤info¤Jukebox wishes are on hold while the track choice vote is running.");
        }

        await this.waitForPrepared();
        const candidates = this.prepared;
        this.prepared = [];
        if (!this.active) return this.voteDone();
        if (candidates.length === 0) {
            tmc.chat("¤error¤Track choice: no eligible TMX tracks available right now – continuing with the map list.");
            return this.voteDone();
        }

        let delay = Number(tmc.settings.get("trackchoice.showDelay")) || 0;
        let reveal = Number(tmc.settings.get("trackchoice.revealSeconds")) || 0;
        let voteSec = Number(tmc.settings.get("trackchoice.voteSeconds")) || 15;
        const chat = await this.getChatTime();
        // seconds of podium left (time spent waiting for TMX above is already gone)
        let podiumLeft = Math.floor((chat.current - (Date.now() - podiumStart)) / 1000);
        if (noPodium) podiumLeft = 0;
        if (this.flowControl) {
            // the map change is held until the vote is done: always the full vote
            if (noPodium) delay = 0;
        } else if (podiumLeft - delay - reveal - 1 < voteSec) {
            // typically the first map after //trackchoice start, when the new ChatTime is not active yet
            delay = 0;
            reveal = Math.min(reveal, 3);
            voteSec = Math.min(voteSec, podiumLeft - reveal - 1);
            tmc.debug(`[trackchoice] podium (${chat.current}ms) shorter than needed, vote shortened to ${voteSec}s`);
        }
        if (voteSec < 3) {
            // podium too short for a vote (first map after start, or ChatTime 0): pick at random
            const pick = candidates[Math.floor(Math.random() * candidates.length)];
            const ok = await this.install(pick);
            if (ok) tmc.chat(`¤info¤Podium too short for a vote – next track randomly picked: ¤white¤${htmlEntities(pick.track.name)}`);
            await this.cleanupLosers(candidates, pick);
            return this.voteDone();
        }
        this.pendingCandidates = candidates;
        this.pendingStart = setTimeout(() => {
            this.pendingStart = null;
            this.pendingCandidates = [];
            this.startVote(candidates, voteSec, reveal, undefined).catch((e) => tmc.cli(`¤error¤[trackchoice] ${e.message}`));
        }, delay * 1000);
    }

    // ------------------------------------------------------------------ vote flow

    async startVote(candidates: Candidate[], voteSec: number, revealSec: number, previewFor: string | undefined) {
        const ui = new VoteUi(previewFor);
        const session = new VoteSession<Candidate>(candidates);
        const vote: RunningVote = {
            session,
            ui,
            candidates,
            preview: previewFor !== undefined,
            endsAt: Date.now() + voteSec * 1000,
            duration: voteSec,
            interval: null,
            timeouts: [],
            actionIds: [],
            countsDirty: false,
            redrawTimer: null,
            revealed: false,
            counts: [],
            winner: -1,
        };
        this.vote = vote;

        ui.cards = candidates.map((c, i) => {
            const action = tmc.ui.addAction(this.onVoteClick.bind(this), i);
            vote.actionIds.push(action);
            return { track: c.track, image: c.image, imageSquare: c.imageSquare, action };
        });
        ui.subtitle = previewFor ? "PREVIEW – nothing will be installed" : "live votes · change your vote until time is up";
        ui.panelOptions = (login) =>
            vote.revealed
                ? { revealed: true, counts: vote.counts, winner: vote.winner, myVote: session.voteOf(login) }
                : { myVote: session.voteOf(login), counts: session.counts(), live: true };
        ui.timer.data = buildTimerData(voteSec, voteSec, `${voteSec}s`, htmlEntities);
        await ui.showAllPanels();
        await ui.showTimer();
        // images the game had not downloaded before stay empty on the first page: draw the panels again.
        // onImageRequest() also redraws right after a download; these two cover requests it can't see.
        if (candidates.some((c) => c.image)) {
            // not within the last 2 s of the vote: the reveal sends the panels anyway
            for (const ms of [3000, 8000].filter((t) => t <= voteSec * 1000 - 2000)) {
                vote.timeouts.push(
                    setTimeout(() => {
                        if (this.vote === vote && !vote.revealed) vote.ui.redraw().catch(() => {});
                    }, ms),
                );
            }
        }

        vote.interval = setInterval(() => {
            if (this.vote !== vote) return;
            const remaining = Math.max(0, Math.ceil((vote.endsAt - Date.now()) / 1000));
            ui.timer.data = buildTimerData(remaining, voteSec, `${remaining}s`, htmlEntities);
            ui.showTimer().catch(() => {});
            // live vote counts: panels are re-sent at most once per second, only when votes changed
            if (vote.countsDirty && remaining > 0) {
                vote.countsDirty = false;
                ui.showAllPanels().catch(() => {});
            }
            if (remaining <= 0) {
                if (vote.interval) clearInterval(vote.interval);
                vote.interval = null;
                this.finishVote(vote, revealSec).catch((e) => tmc.cli(`¤error¤[trackchoice] ${e.message}`));
            }
        }, 1000);
    }

    async onVoteClick(login: string, index: number) {
        const vote = this.vote;
        if (!vote) return;
        if (vote.preview && login !== vote.ui.recipient) return;
        // players may change their vote until the timer runs out
        const res = vote.session.cast(login, index);
        if (res !== "ok" && res !== "changed") return;
        const name = htmlEntities(vote.candidates[index].track.name);
        tmc.chat(res === "ok" ? `¤info¤Vote cast for ¤white¤${name}` : `¤info¤Vote changed to ¤white¤${name}`, login);
        vote.countsDirty = true;
        await vote.ui.showPanel(login); // the voter sees their choice at once, everyone else with the next tick
    }

    /** a player joined during the vote: give them a panel */
    async onPlayerConnect(player: any) {
        const login = player?.login;
        if (!login || !this.vote || this.vote.preview) return;
        await this.vote.ui.showPanel(login);
    }

    async onPlayerDisconnect(player: any) {
        if (player?.login) this.vote?.ui.forget(player.login);
    }

    async finishVote(vote: RunningVote, revealSec: number) {
        if (this.vote !== vote) return;
        // a draw (including "no votes at all") is decided at random among the leading tracks
        const { winner, counts, tie } = vote.session.close();
        const pick = vote.candidates[winner];
        const total = counts.reduce((a, b) => a + b, 0);

        vote.revealed = true;
        vote.counts = counts;
        vote.winner = winner;
        const leaders = counts.filter((c) => c === counts[winner]).length;
        vote.ui.subtitle = `${total} ${total === 1 ? "vote" : "votes"} cast${tie ? ` · draw – picked at random among ${leaders}` : ""}`;
        await vote.ui.showAllPanels();

        let ok = true;
        if (!vote.preview) {
            ok = await this.install(pick);
            if (ok) {
                const why = total === 0 ? " ¤gray¤(no votes – random pick)" : tie ? ` ¤gray¤(draw – random pick among ${leaders} tracks)` : "";
                tmc.chat(
                    `¤info¤Next track: ¤white¤${htmlEntities(pick.track.name)} ¤info¤by ¤white¤${htmlEntities(pick.track.author)} ¤info¤with ¤white¤${counts[winner]}¤info¤/${total} votes${why}`,
                );
            } else {
                tmc.chat("¤error¤Track choice: could not install the winning track – continuing with the map list.");
            }
        }

        const label = (s: number) => (ok ? `NEXT: ${pick.track.name}  –  loading in ${s}s` : "Could not load the winning track");
        vote.ui.timer.data = buildTimerData(0, 1, label(revealSec), htmlEntities);
        await vote.ui.showTimer();
        for (let s = revealSec - 1; s >= 1; s--) {
            vote.timeouts.push(
                setTimeout(
                    () => {
                        if (this.vote !== vote) return;
                        vote.ui.timer.data = buildTimerData(0, 1, label(s), htmlEntities);
                        vote.ui.showTimer().catch(() => {});
                    },
                    (revealSec - s) * 1000,
                ),
            );
        }
        vote.timeouts.push(
            setTimeout(() => {
                if (this.vote === vote) this.abortVote();
            }, revealSec * 1000),
        );
        if (!vote.preview) {
            // tracks that were offered but not chosen become less likely for the next few votes
            this.loserPenalty.recordVote(vote.candidates.filter((c) => c !== pick).map((c) => trackKey(c.track)));
            await this.cleanupLosers(vote.candidates, ok ? pick : null);
        }
    }

    /** Removes the vote UI and timers (used for normal end, abort, stop, unload) and releases a held transition. */
    abortVote() {
        let realVoteEnded = false;
        if (this.pendingStart) {
            clearTimeout(this.pendingStart);
            this.pendingStart = null;
            this.deleteCandidateFiles(this.pendingCandidates).catch(() => {});
            this.pendingCandidates = [];
            realVoteEnded = true;
        }
        const vote = this.vote;
        if (vote) {
            this.vote = null;
            if (vote.interval) clearInterval(vote.interval);
            for (const t of vote.timeouts) clearTimeout(t);
            if (vote.redrawTimer) clearTimeout(vote.redrawTimer);
            for (const id of vote.actionIds) tmc.ui.removeAction(id);
            const unfinished = vote.session.open;
            vote.session.open = false;
            vote.ui.destroy().catch(() => {});
            // a real vote that never reached the reveal: its downloaded files are not needed anymore
            if (unfinished && !vote.preview) this.deleteCandidateFiles(vote.candidates).catch(() => {});
            if (!vote.preview) realVoteEnded = true;
        }
        if (realVoteEnded) this.voteDone();
    }

    // ------------------------------------------------------------------ manual flow control (hold the map change)

    /**
     * TmForever can make the server wait at every game-state transition (ManualFlowControlEnable) until
     * the controller calls ManualFlowControlProceed. While a vote is pending we hold the transition that
     * leaves the finished map (Cup mode goes to the next map without a podium; a podium shorter than the
     * vote is extended the same way) and proceed every other transition immediately.
     * Transitions *into* the podium are never held. Exact transition names are not documented, so every
     * distinct name is logged once.
     */
    async enableFlowControl(login: string | undefined) {
        if (this.flowControl || tmc.settings.get("trackchoice.flowControl") === false) return;
        try {
            const state = Number(await tmc.server.call("ManualFlowControlIsEnabled"));
            if (state === 2) {
                const msg = "¤warning¤Track choice: another controller connection already uses manual flow control – Cup votes may be cut short.";
                tmc.cli(msg);
                if (login) tmc.chat(msg, login);
                return;
            }
            await tmc.server.call("ManualFlowControlEnable", true);
            this.flowControl = true;
            tmc.debug("[trackchoice] manual flow control enabled");
        } catch (e: any) {
            tmc.cli(`¤error¤[trackchoice] ManualFlowControlEnable failed: ${e.message}`);
        }
    }

    async disableFlowControl() {
        this.releaseHold("stop");
        if (!this.flowControl) return;
        this.flowControl = false;
        try {
            await tmc.server.call("ManualFlowControlEnable", false);
        } catch (e: any) {
            tmc.cli(`¤error¤[trackchoice] ManualFlowControlEnable(false) failed: ${e.message}`);
        }
    }

    async onFlowTransition(data: any) {
        const transition = String(data?.[0] ?? "");
        if (!this.seenTransitions.has(transition)) {
            this.seenTransitions.add(transition);
            tmc.cli(`¤info¤[trackchoice] flow transition seen: ¤white¤${transition}`);
        }
        if (!this.flowControl) return;
        let hold = false;
        try {
            hold = await this.shouldHold(transition);
        } catch {
            hold = false;
        }
        // re-check after the await: the vote may have been declared done meanwhile
        if (hold && this.votePending && !this.heldTransition && this.flowControl) {
            this.heldTransition = transition;
            const g = (k: string) => Number(tmc.settings.get(`trackchoice.${k}`)) || 0;
            const maxMs = (g("showDelay") + g("voteSeconds") + g("revealSeconds") + 20) * 1000 + PREPARE_WAIT_MS;
            this.holdTimer = setTimeout(() => this.releaseHold("safety timeout"), maxMs);
            tmc.debug(`[trackchoice] holding transition "${transition}" until the vote is done`);
            return;
        }
        this.proceed();
    }

    async shouldHold(transition: string): Promise<boolean> {
        const [fromRaw, toRaw = ""] = transition.split("->");
        const from = fromRaw.trim().toLowerCase();
        const to = toRaw.trim().toLowerCase();
        if (to.includes("podium")) return false; // the podium is where the vote is shown
        if (!from.includes("play") && !from.includes("podium")) return false; // e.g. the next map starting
        if (!this.endSeen && from.includes("play")) await sleep(250); // in case EndChallenge arrives just after
        return this.endSeen && this.votePending;
    }

    proceed() {
        tmc.server.send("ManualFlowControlProceed");
    }

    releaseHold(reason: string) {
        if (this.holdTimer) clearTimeout(this.holdTimer);
        this.holdTimer = null;
        if (!this.heldTransition) return;
        tmc.cli(`¤info¤[trackchoice] releasing held transition ¤white¤${this.heldTransition} ¤info¤(${reason})`);
        this.heldTransition = null;
        this.proceed();
    }

    /** the vote for the finished map is over (or won't happen): let the server continue */
    voteDone() {
        this.votePending = false;
        this.releaseHold("vote done");
    }

    /** Adds the track to the maplist (if needed) and makes it the next challenge. */
    async install(c: Candidate): Promise<boolean> {
        try {
            let file = c.file;
            const existing = c.uid ? tmc.maps.getMap(c.uid) : undefined;
            if (existing) {
                file = existing.FileName;
            } else {
                await tmc.server.call("AddMap", file);
            }
            await tmc.server.call("ChooseNextMap", file);
            this.playedKeys.add(trackKey(c.track));
            if (c.uid) this.playedUids.add(c.uid);
            return true;
        } catch (e: any) {
            tmc.cli(`¤error¤[trackchoice] install failed for ${c.file}: ${e.message}`);
            return false;
        }
    }

    // ------------------------------------------------------------------ candidate preparation

    startPreparing() {
        if (!this.active) return;
        const token = ++this.prepareToken;
        const run = this.prepareCandidates(token)
            .catch((e) => tmc.cli(`¤error¤[trackchoice] preparing candidates failed: ${e.message}`))
            .finally(() => {
                if (this.preparing === run) this.preparing = null;
            });
        this.preparing = run;
    }

    async waitForPrepared() {
        if (this.preparing) await Promise.race([this.preparing, sleep(PREPARE_WAIT_MS)]);
    }

    criteria(): Criteria {
        const s = (k: string) => Number(tmc.settings.get(`trackchoice.${k}`)) * 1000;
        return {
            maxAuthorTime: s("maxAuthorTime"),
            preferredMin: s("preferredMin"),
            preferredMax: s("preferredMax"),
            relaxedMin: s("relaxedMin"),
            relaxedMax: s("relaxedMax"),
            allowedEnvs: this.serverHasUnited() ? VANILLA_IDS : [STADIUM_ID],
        };
    }

    exclusions(): Exclusions {
        const uids = new Set(this.playedUids);
        const cur = tmc.maps.currentMap?.UId;
        if (cur) uids.add(cur);
        return { keys: new Set([...this.playedKeys, ...this.rejectedKeys]), uids };
    }

    serverHasUnited(): boolean {
        const mask = (tmc.server.packmask || "").toLowerCase();
        return mask === "" || mask.includes("united");
    }

    async prepareCandidates(token: number) {
        const old = this.prepared;
        this.prepared = [];
        await this.deleteCandidateFiles(old);

        const crit = this.criteria();
        const tracks = await this.gatherTracks(crit, token);
        if (token !== this.prepareToken) return;

        const stadiumBias = Math.max(1, Number(tmc.settings.get("trackchoice.stadiumBias")) || 1);
        this.loserPenalty.initial = Number(tmc.settings.get("trackchoice.loserPenalty"));
        this.loserPenalty.recoveryVotes = Math.max(0, Number(tmc.settings.get("trackchoice.loserRecovery")) || 0);
        const envPoolSetting = Number(tmc.settings.get("trackchoice.envPoolWeight"));
        const envPool = Number.isFinite(envPoolSetting) ? Math.max(0, envPoolSetting) : DEFAULT_ENV_POOL;
        const weights = { stadium: 1 / stadiumBias, envPool, trackFactor: (t: TmxTrack) => this.loserPenalty.factor(trackKey(t)) };

        // card by card: each pick knows the cards already chosen (environments, Stadium); a track that
        // fails its download check is dropped and the card is picked again
        const pool = eligibleTracks(tracks, crit, this.exclusions());
        const out: Candidate[] = [];
        const tiers: number[] = [];
        for (let attempt = 0; out.length < 3 && attempt < MAX_ATTEMPTS && token === this.prepareToken; attempt++) {
            const pick = pickNext(
                pool,
                out.map((c) => c.track),
                this.phrase,
                crit,
                Math.random,
                weights,
            );
            if (!pick) break;
            pool.splice(pool.indexOf(pick.track), 1);
            try {
                const c = await this.materialize(pick.track, crit);
                if (c && !out.some((o) => o.uid === c.uid)) {
                    out.push(c);
                    tiers.push(pick.tier + 1);
                } else if (c && !c.preexisting) await this.deleteFile(c.file);
            } catch (e: any) {
                tmc.debug(`[trackchoice] skipping ${trackKey(pick.track)}: ${e.message}`);
                this.rejectedKeys.add(trackKey(pick.track));
            }
        }
        tmc.debug(`[trackchoice] ${tracks.length} tracks known, ${pool.length + out.length} eligible, picked from tiers ${tiers.join(",")}`);
        if (token !== this.prepareToken) {
            await this.deleteCandidateFiles(out);
            return;
        }
        this.prepared = out;
        await this.preloadImages();
        tmc.debug(`[trackchoice] prepared: ${out.map((c) => `${c.track.name} [${c.track.id}]`).join(" | ")}`);
    }

    /**
     * Tracks to pick from, with as few TMX queries as possible:
     *  - phrase search: `searchPages` pages once per phrase, kept for the session; the next pages only
     *    when the unplayed phrase tracks can't fill a vote (fewer than 3, or fewer than 3 environments),
     *  - random samples (`randomPages` random upload-date windows): only when the phrase can't fill a
     *    vote that way, or no phrase was given.
     */
    async gatherTracks(crit: Criteria, token: number): Promise<TmxTrack[]> {
        const api = this.api;
        const phrase = this.phrase;
        const base = { count: 100, maxAuthorTime: crit.maxAuthorTime, environments: crit.allowedEnvs };
        const ex = this.exclusions();
        // a vote needs 3 tracks from 3 environments (only Stadium exists on TMNF-X / TMN-X)
        const envTarget = this.site === "tmnf" || this.site === "tmn" ? 1 : Math.min(3, crit.allowedEnvs.length);
        const enough = (list: TmxTrack[]) => {
            const usable = eligibleTracks(list, crit, ex).filter((t) => matchesPhrase(t.name, phrase));
            return usable.length >= 3 && new Set(usable.map((t) => t.environment)).size >= envTarget;
        };

        // 1) phrase search (TMX matches whole words only, so results are re-checked as substrings here)
        let phraseTracks: TmxTrack[] = [];
        if (phrase) {
            const key = `${this.site}|${phrase.toLowerCase()}`;
            if (!this.pool || this.pool.key !== key) this.pool = { key, tracks: [], after: undefined, more: true };
            const pool = this.pool;
            if (pool.more && !enough(pool.tracks)) {
                const pages = Math.max(1, Number(tmc.settings.get("trackchoice.searchPages")) || 1);
                for (let i = 0; i < pages && pool.more; i++) {
                    if (token !== this.prepareToken) return [];
                    const res = await api.search({ ...base, name: phrase, after: pool.after });
                    pool.tracks = dedupe([...pool.tracks, ...res.tracks.filter((t) => matchesPhrase(t.name, phrase))]);
                    pool.more = res.more && res.lastId !== null;
                    pool.after = res.lastId ?? pool.after;
                }
            }
            phraseTracks = pool.tracks;
            if (enough(phraseTracks)) return phraseTracks;
        }
        if (token !== this.prepareToken) return [];

        // 2) random samples from random upload-date windows: fallback when the phrase runs dry
        const random: TmxTrack[] = [];
        const pages = Math.max(0, Number(tmc.settings.get("trackchoice.randomPages")) || 0);
        for (let i = 0; i < pages; i++) {
            if (token !== this.prepareToken) return [];
            try {
                const w = randomDateWindow(this.site, RANDOM_WINDOW_DAYS);
                const res = await api.search({ ...base, uploadedAfter: w.from, uploadedBefore: w.to });
                random.push(...res.tracks);
            } catch (e: any) {
                tmc.debug(`[trackchoice] random sample failed: ${e.message}`);
            }
        }
        if (phrase && this.pool) {
            // names containing the phrase inside a word ("Lollipop" for "lol"), which the word search misses
            const extra = random.filter((t) => matchesPhrase(t.name, phrase));
            if (extra.length) this.pool.tracks = dedupe([...this.pool.tracks, ...extra]);
        }
        return [...phraseTracks, ...random];
    }

    /** Downloads + validates one track. Returns null if it must not be offered. */
    async materialize(track: TmxTrack, crit: Criteria): Promise<Candidate | null> {
        const imagePromise = this.resolveImage(track);
        track.tagNames = await this.api.tagNames(track).catch(() => []);
        if (track.uid) {
            const existing = tmc.maps.getMap(track.uid);
            if (existing) return { track, file: existing.FileName, uid: track.uid, ...(await imagePromise), preexisting: true };
        }
        const rel = `${TRACK_DIR}${track.site}_${track.id}.Challenge.Gbx`;
        const buf = await this.api.download(track.id);
        await this.writeFile(rel, buf);

        let info: any;
        try {
            info = await tmc.server.call("GetChallengeInfo", rel);
        } catch {
            info = await tmc.server.call("GetChallengeInfo", tmc.mapsPath + rel);
        }
        const env = String(info?.Environnement ?? "").toLowerCase();
        const uid = String(info?.UId ?? "");
        const at = Number(info?.AuthorTime ?? 0);
        const ex = this.exclusions();
        let reason = "";
        if (!uid) reason = "no UId";
        else if (!VANILLA_GBX_ENVS.includes(env)) reason = `environment ${env}`;
        else if (crit.allowedEnvs.length === 1 && env !== "stadium") reason = "not Stadium";
        else if (ex.uids.has(uid)) reason = "already played";
        else if (!(at > 0) || at >= crit.maxAuthorTime) reason = `author time ${at}`;
        if (reason) {
            await this.deleteFile(rel);
            this.rejectedKeys.add(trackKey(track));
            tmc.debug(`[trackchoice] rejected ${trackKey(track)} after download: ${reason}`);
            return null;
        }
        const img = await imagePromise;
        const existing = tmc.maps.getMap(uid);
        if (existing) {
            await this.deleteFile(rel);
            return { track, file: existing.FileName, uid, ...img, preexisting: true };
        }
        return { track: { ...track, uid }, file: rel, uid, ...img, preexisting: false };
    }

    // ------------------------------------------------------------------ thumbnails

    imageKeyOf(url: string): string {
        return url.match(/trackchoice\/([a-z0-9_]+)\.(jpg|png)$/)?.[1] ?? "";
    }

    /**
     * The image server just handed a card image to a player's game. Live test: the game draws a newly
     * downloaded image only when the page is sent again, so redraw the vote panels 1.5 s later
     * (several downloads in that window share one redraw).
     */
    onImageServed(key: string) {
        const vote = this.vote;
        if (!vote || vote.revealed || vote.redrawTimer) return;
        if (!vote.candidates.some((c) => c.image && this.imageKeyOf(c.image) === key)) return;
        vote.redrawTimer = setTimeout(() => {
            vote.redrawTimer = null;
            if (this.vote === vote && !vote.revealed) vote.ui.redraw().catch(() => {});
        }, 1500);
    }

    describeImage(c: Candidate): string {
        if (!c.image) return "¤gray¤(no image – environment colour)";
        return this.imageKeyOf(c.image).endsWith("_t") ? "¤gray¤(in-game thumbnail)" : "¤gray¤(TMX screenshot)";
    }

    /**
     * Makes every player's game download the candidates' images while they are still racing.
     * A forced map skip goes straight into the map change, and the game did not fetch manialink
     * images in that state (black cards) – images already in the client's cache show at once.
     * The page is public (new players get it on connect) and practically invisible: one 0.5-unit
     * quad per image in the top-left corner.
     */
    async preloadImages() {
        const urls = this.prepared.map((c) => c.image).filter((u) => !!u);
        if (!this.active || urls.length === 0) return;
        if (!this.preload) {
            this.preload = new Manialink(undefined);
            this.preload.template = `${TPL}preload.xml.twig`;
            this.preload.canHide = false;
        }
        this.preload.data = { urls: urls.map((u) => htmlEntities(u)) };
        try {
            await tmc.ui.displayManialink(this.preload);
        } catch (e: any) {
            tmc.debug(`[trackchoice] preload failed: ${e.message}`);
        }
    }

    /** Starts the image server and works out the URL players reach it on. */
    async startImageProxy(login: string | undefined, restart: boolean) {
        if (restart) await this.imageProxy.stop();
        this.imageBaseUrl = "";
        const port = Number(tmc.settings.get("trackchoice.imagePort")) || 0;
        if (port <= 0) return;
        try {
            await this.imageProxy.start(port);
        } catch (e: any) {
            const msg = `¤error¤Track choice: image server could not listen on port ${port} (${e.code ?? e.message}) – no thumbnails.`;
            tmc.cli(msg);
            if (login) tmc.chat(msg, login);
            return;
        }
        let base = String(tmc.settings.get("trackchoice.imageUrl") ?? "").trim();
        if (!base) {
            try {
                const info = await tmc.server.call("GetSystemInfo");
                if (info?.PublishedIp) base = `http://${info.PublishedIp}:${this.imageProxy.port}/`;
            } catch (e: any) {
                tmc.debug(`[trackchoice] GetSystemInfo failed: ${e.message}`);
            }
        }
        if (!base) {
            const msg = "¤error¤Track choice: couldn't detect the server's public IP – set ¤white¤trackchoice.imageUrl ¤error¤for thumbnails.";
            tmc.cli(msg);
            if (login) tmc.chat(msg, login);
            return;
        }
        if (!base.endsWith("/")) base += "/";
        this.imageBaseUrl = base;
        this.imageProxy.onServed = this.onImageServed.bind(this);
        tmc.cli(`¤info¤[trackchoice] thumbnails served at ¤white¤${base}trackchoice/`);
    }

    /** Downloads the TMX image and returns the URL clients load it from ("" = placeholder). */
    async resolveImage(track: TmxTrack): Promise<{ image: string; imageSquare: boolean }> {
        const none = { image: "", imageSquare: false };
        if (!this.imageBaseUrl || !this.imageProxy.running) return none;
        // priority (user): 1) TMX screenshot, 2) in-game thumbnail from the track file, 3) environment tint
        const prefer: ImageKind = tmc.settings.get("trackchoice.imageSource") === "thumbnail" ? "thumbnail" : "screenshot";
        try {
            const got = await this.api.fetchImage(track, prefer);
            if (!got) return none;
            const key = `${track.site}_${track.id}_${got.kind === "thumbnail" ? "t" : "s"}`;
            const imgPath = this.imageProxy.register(key, got.buf);
            if (!imgPath) {
                tmc.debug(`[trackchoice] image of ${key} has an unsupported format`);
                return none;
            }
            return { image: this.imageBaseUrl + imgPath, imageSquare: got.kind === "thumbnail" };
        } catch (e: any) {
            tmc.debug(`[trackchoice] image of ${trackKey(track)} failed: ${e.message}`);
            return none;
        }
    }

    // ------------------------------------------------------------------ files

    localTracksDir(): string | null {
        return tmc.mapsPath && fs.existsSync(tmc.mapsPath) ? tmc.mapsPath : null;
    }

    async writeFile(rel: string, buf: Buffer) {
        const local = this.localTracksDir();
        if (local) {
            const full = path.join(local, rel);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, new Uint8Array(buf));
            return;
        }
        // controller runs on another machine than the dedicated server
        const ok = await tmc.server.call("WriteFile", rel, buf);
        if (!ok) throw new Error("WriteFile failed");
    }

    async deleteFile(rel: string) {
        const local = this.localTracksDir();
        if (!local || !rel.startsWith(TRACK_DIR)) return; // remote servers: file is just left (overwritten on reuse)
        if (tmc.maps.getMaplist().some((m) => m.FileName?.replaceAll("\\", "/") === rel)) return;
        try {
            fs.rmSync(path.join(local, rel), { force: true });
        } catch (e: any) {
            tmc.debug(`[trackchoice] could not delete ${rel}: ${e.message}`);
        }
    }

    async deleteCandidateFiles(list: Candidate[]) {
        for (const c of list) if (!c.preexisting) await this.deleteFile(c.file);
    }

    async discardPrepared() {
        const list = this.prepared;
        this.prepared = [];
        await this.deleteCandidateFiles(list);
    }

    async cleanupLosers(candidates: Candidate[], winner: Candidate | null) {
        await this.deleteCandidateFiles(candidates.filter((c) => c !== winner));
    }

    // ------------------------------------------------------------------ podium length (ChatTime)

    neededChatTimeMs(): number {
        const g = (k: string) => Number(tmc.settings.get(`trackchoice.${k}`)) || 0;
        return (g("showDelay") + g("voteSeconds") + g("revealSeconds")) * 1000 + 1500;
    }

    async getChatTime(): Promise<{ current: number; next: number }> {
        try {
            const r = await tmc.server.call("GetChatTime");
            if (typeof r === "number") return { current: r, next: r };
            return { current: Number(r?.CurrentValue ?? 0), next: Number(r?.NextValue ?? r?.CurrentValue ?? 0) };
        } catch (e: any) {
            tmc.cli(`¤error¤[trackchoice] GetChatTime failed: ${e.message}`);
            return { current: 0, next: 0 };
        }
    }

    async applyChatTime() {
        try {
            if (this.savedChatTime === null) this.savedChatTime = (await this.getChatTime()).next;
            await tmc.server.call("SetChatTime", this.neededChatTimeMs());
        } catch (e: any) {
            tmc.cli(`¤error¤[trackchoice] SetChatTime failed: ${e.message}`);
        }
    }

    async restoreChatTime() {
        if (this.savedChatTime === null) return;
        try {
            await tmc.server.call("SetChatTime", this.savedChatTime);
        } catch (e: any) {
            tmc.cli(`¤error¤[trackchoice] SetChatTime restore failed: ${e.message}`);
        }
        this.savedChatTime = null;
    }

    // ------------------------------------------------------------------ jukebox hold

    /** While active, the jukebox's own end-of-map handler is detached so queued wishes wait. */
    holdJukebox() {
        const jb = tmc.plugins.jukebox as any;
        if (!jb || typeof jb.onEndRace !== "function") return;
        if (isAttached("Trackmania.EndMap", jb.onEndRace)) {
            tmc.server.removeListener("Trackmania.EndMap", jb.onEndRace);
        }
        this.heldJukebox = jb;
    }

    releaseJukebox() {
        const jb = this.heldJukebox;
        this.heldJukebox = null;
        if (!jb || tmc.plugins.jukebox !== jb) return; // jukebox was unloaded/reloaded meanwhile
        if (!isAttached("Trackmania.EndMap", jb.onEndRace)) {
            tmc.server.addListener("Trackmania.EndMap", jb.onEndRace, jb);
        }
    }
}

function isAttached(event: string, fn: any): boolean {
    return tmc.server.events.rawListeners(event).some((l: any) => l === fn || l.listener === fn);
}

function dedupe(tracks: TmxTrack[]): TmxTrack[] {
    const seen = new Set<string>();
    return tracks.filter((t) => {
        const k = trackKey(t);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
    });
}
