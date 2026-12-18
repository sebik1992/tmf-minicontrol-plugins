/** Test fixtures. Several entries are real TMUF-X results (Dec 2026), the rest cover edge cases. */
import type { TmxTrack } from "../../userdata/plugins/trackchoice/tmx";

export function raw(id: number, name: string, env: number, car: number, at: number, extra: Record<string, any> = {}) {
    return {
        TrackId: id,
        TrackName: name,
        UId: `uid_${id}`,
        AuthorTime: at,
        Environment: env,
        Car: car,
        PrimaryType: 0,
        UnlimiterVersion: null,
        Authors: [{ User: { UserId: 1, Name: `author${id}` }, Role: "" }],
        Images: [{ Width: 400, Height: 300, HasHighQuality: false }],
        HasThumbnail: true,
        Difficulty: id % 4,
        Tags: [2, 3],
        ...extra,
    };
}

/** What TMX returns for name=old (word search) */
export const PHRASE_RESULTS = [
    raw(425078, "Old, old track", 2, 2, 56120), // Desert, relaxed AT
    raw(2137056, "Old Deal Old Champ", 7, 7, 51590), // Stadium
    raw(4314798, "[Old] Hold Race", 3, 3, 142340), // AT too long -> hard reject
    raw(2366005, "Old City", 1, 1, 37110, { Images: [] }), // Snow, preferred, thumbnail only
    raw(2378866, "Old Castle", 3, 3, 162710), // AT too long
    raw(900001, "Old Bay Run", 6, 6, 30000), // Bay, preferred
    raw(900002, "Old Coast", 5, 5, 25000), // Coast, preferred
    raw(900003, "Old Island Unlimiter", 4, 4, 30000, { UnlimiterVersion: 7 }), // unlimiter
    raw(900004, "Old Highlands", 8, 8, 30000), // custom env
    raw(900005, "Old NewSnow envimix", 5, 9, 30000), // NewSnow car
    raw(900006, "Old Platform", 5, 5, 30000, { PrimaryType: 2 }), // not race
    raw(900007, "Old Stadium Short", 7, 7, 20000), // Stadium preferred
];

/** What a random page returns (no name filter) – includes an infix match */
export const RANDOM_RESULTS = [
    raw(800001, "COLD SHORE 2", 5, 5, 33000), // infix "old" match!
    raw(800002, "Random Rally", 3, 3, 40000),
    raw(800003, "Random Stadium", 7, 7, 30000),
    raw(800004, "Random Snow", 1, 1, 70000),
    raw(800005, "Random Island", 4, 4, 28000),
];

export function track(id: number, name: string, env: number, at: number, extra: Partial<TmxTrack> = {}): TmxTrack {
    return {
        site: "tmuf",
        id,
        name,
        uid: `uid_${id}`,
        authorTime: at,
        environment: env,
        car: env,
        primaryType: 0,
        unlimiterVersion: null,
        author: "a",
        hasImages: true,
        hasThumbnail: true,
        difficulty: 1,
        tags: [],
        ...extra,
    };
}

export const COLORS = {
    white: "fff",
    gray: "aaa",
    black: "000",
    highlight: "f07",
    title_fg: "fff",
    title_bg: "000",
    widget_bg: "000",
    widget_text: "fff",
    window_bg: "123",
    window_text: "fff",
    button_bg: "778",
    button_bg_hover: "f07",
    button_text: "fff",
    success: "0f0",
    window_bg_dark: "012",
    window_bg_light: "234",
    info: "fff",
    error: "f00",
    warning: "fa0",
};
