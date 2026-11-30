// The night before (1.7): the pure rules. The day boundaries, the evening
// card, the held list (re-sorting keeps ticks; a typed-only dump is split
// for the morning), the morning's order, Save (dated, tagged, never pushing
// anything out), the tag, the sort's fallbacks, the reminder, and loading
// saves. Local-time fixtures: 26 Nov 2026 is a Thursday.
import { describe, expect, it, vi } from "vitest";

import { MomentumAiError } from "../lib/daily-tasks/ai-status";
import {
  addFirstLabel,
  aiCanHoldAll,
  clampReminderMinutes,
  DEFAULT_NIGHT_BEFORE,
  emptyNightList,
  heldLine,
  isFromLastNight,
  letGoLabel,
  letGoQuestion,
  liveNightLists,
  MAX_NIGHT_ITEMS,
  morningList,
  morningOrder,
  NIGHT_AI_CHUNK_ROWS,
  NIGHT_AI_MAX_ROWS,
  NIGHT_SORT_TIMEOUT_MS,
  nightChunks,
  nightLines,
  NIGHT_BEFORE_KIND,
  nightBeforeReminder,
  nightDoneLine,
  nightItemWhen,
  nightSplit,
  nightTarget,
  nightToast,
  normalizeNightBefore,
  normalizeNightList,
  normalizeNightLists,
  saveNightItem,
  sentencesOf,
  showsNightCard,
  sortedSpoken,
  sortNight,
  textAhead,
  withNightList,
  withSortedItems,
  withoutNightItem,
  withTextLines,
} from "../lib/daily-tasks/night-before";
import type { ReminderContext } from "../lib/daily-tasks/reminder-plan";
import { savedItemsView } from "../lib/daily-tasks/resurface";
import { buildInitialState, normalizeState } from "../lib/daily-tasks/storage";
import {
  DEFAULT_NOTIFICATIONS,
  MAX_PARKED_TASKS,
  type AppState,
  type NightList,
  type ParkedTask,
} from "../lib/daily-tasks/types";

const THU = "2026-11-26";
const FRI = "2026-11-27";
const WED = "2026-11-25";
const AT = "2026-11-27T08:00:00.000Z";

function stateOn(day: string, extra: Partial<AppState> = {}): AppState {
  const [y, m, d] = day.split("-").map(Number);
  return { ...buildInitialState(new Date(y, m - 1, d, 9)), ...extra };
}

const parked = (text: string, extra: Partial<ParkedTask> = {}): ParkedTask => ({
  id: `p_${text}`,
  text,
  parkedAt: "2026-11-20T10:00:00.000Z",
  ...extra,
});

const list = (texts: string[], picked: string[] = [], extra: Partial<NightList> = {}): NightList => ({
  forDay: FRI,
  nightOf: THU,
  text: texts.join("\n"),
  items: texts.map((text, index) => ({ id: `n${index}`, text, picked: picked.includes(text) })),
  source: "local",
  createdAt: "2026-11-26T21:00:00.000Z",
  ...extra,
});

describe("nightTarget: which day a dump plans", () => {
  it.each([
    [17, null],
    [18, { forDate: FRI, nightOf: THU }],
    [23, { forDate: FRI, nightOf: THU }],
    [0, { forDate: THU, nightOf: WED }],
    [3, { forDate: THU, nightOf: WED }],
    [4, null],
  ])("at %i:00 → %j", (hour, expected) => {
    expect(nightTarget(THU, hour)).toEqual(expected);
  });

  it("a closed day opens it early; after midnight it is still last night", () => {
    expect(nightTarget(THU, 15, true)).toEqual({ forDate: FRI, nightOf: THU });
    expect(nightTarget(THU, 2, true)).toEqual({ forDate: THU, nightOf: WED });
  });
});

describe("the evening card", () => {
  const target = { forDate: FRI, nightOf: THU };
  const base = {
    target,
    today: THU,
    record: DEFAULT_NIGHT_BEFORE,
    lists: [] as NightList[],
    firstRunActive: false,
    sundayCardShowing: false,
  };

  it("prompts, then says 'Kept till morning' once something is held (even half-typed)", () => {
    expect(showsNightCard(base)).toBe("prompt");
    expect(showsNightCard({ ...base, lists: [list(["Call the dentist"])] })).toBe("held");
    expect(showsNightCard({ ...base, lists: [{ ...list([]), text: "call the den" }] })).toBe("held");
    // An empty list, or this morning's (still undecided), is no list for tonight.
    expect(showsNightCard({ ...base, lists: [list([])] })).toBe("prompt");
    expect(showsNightCard({ ...base, lists: [list(["Old"], [], { forDay: THU, nightOf: WED })] })).toBe("prompt");
  });

  it("hides once closed for the night, outside the evening, in first run, under the Sunday reset", () => {
    expect(showsNightCard({ ...base, record: { ...DEFAULT_NIGHT_BEFORE, dismissedFor: THU } })).toBeNull();
    expect(showsNightCard({ ...base, record: { ...DEFAULT_NIGHT_BEFORE, dismissedFor: WED } })).toBe("prompt");
    expect(showsNightCard({ ...base, target: null })).toBeNull();
    expect(showsNightCard({ ...base, firstRunActive: true })).toBeNull();
    expect(showsNightCard({ ...base, sundayCardShowing: true })).toBeNull();
  });

  it("after midnight a held list is the morning card's, not this one", () => {
    const late = { ...base, today: FRI, target: { forDate: FRI, nightOf: THU } };
    expect(showsNightCard({ ...late, lists: [list(["Call the dentist"])] })).toBeNull();
    // A typed-only list is the morning card's too (it's split for it).
    expect(showsNightCard({ ...late, lists: [{ ...list([]), text: "Call the dentist" }] })).toBeNull();
    expect(showsNightCard(late)).toBe("prompt");
  });
});

describe("the held list", () => {
  it("re-sorting keeps what was ticked first (and its id); new rows start unticked", () => {
    const before = list(["Call the dentist", "Buy milk"], ["Buy milk"]);
    const after = withSortedItems(before, { items: ["buy milk", "Email Sam"], source: "ai" }, "buy milk\nEmail Sam", (i) => `new${i}`);
    expect(after.items).toEqual([
      { id: "n1", text: "Buy milk", picked: true },
      { id: "new1", text: "Email Sam", picked: false },
    ]);
    expect(after.source).toBe("ai");
    expect(after.sortedText).toBe("buy milk\nEmail Sam");
    expect(textAhead(after)).toBe(true);
    expect(textAhead({ ...after, text: "buy milk\nEmail Sam" })).toBe(false);
  });

  it("words added after the list was made (Edit, then closed) become rows; nothing typed is lost", () => {
    // The AI reworded the first two lines: they aren't added again.
    const made = {
      ...list(["Call the dentist", "Buy milk"], ["Buy milk"]),
      text: "dentist\nmilk",
      sortedText: "dentist\nmilk",
    };
    const edited = { ...made, text: "dentist\nmilk\nCall mum" };
    const merged = withTextLines(edited);
    expect(merged.items.map((item) => [item.text, item.picked])).toEqual([
      ["Call the dentist", false],
      ["Buy milk", true],
      ["Call mum", false],
    ]);
    expect(merged.items.slice(0, 2).map((item) => item.id)).toEqual(["n0", "n1"]);
    expect(textAhead(merged)).toBe(false);
    expect(withTextLines(merged)).toBe(merged);
    // The morning card shows it, with the same id the store will use.
    expect(morningList([edited], FRI)?.items[2]).toEqual(merged.items[2]);
    // A list from before sortedText counts as made from its words.
    expect(withTextLines(list(["A"]))).toEqual(list(["A"]));
  });

  it("a long dump keeps every line (not the brain dump's 23), up to what the dump can hold", () => {
    const lines = Array.from({ length: 45 }, (_, i) => `Thing ${i + 1}`);
    expect(nightSplit(lines.join("\n"))).toHaveLength(45);
    // The most lines a full dump can have (one letter each) all fit.
    const tiny = Array.from({ length: MAX_NIGHT_ITEMS }, (_, i) => String.fromCodePoint(0x4e00 + i)).join("\n");
    expect(nightSplit(tiny)).toHaveLength(MAX_NIGHT_ITEMS);
  });

  it("holds two lists, one per day: tonight's never replaces this morning's", () => {
    const morning = list(["Old"], [], { forDay: THU, nightOf: WED });
    const tonight = list(["New"]);
    const both = withNightList([morning], tonight);
    expect(both.map((l) => l.forDay)).toEqual([THU, FRI]);
    expect(withNightList(both, { ...tonight, text: "New\nMore" }).find((l) => l.forDay === THU)).toBe(morning);
    // A third day pushes out the oldest.
    expect(withNightList(both, list(["Later"], [], { forDay: "2026-11-28" })).map((l) => l.forDay)).toEqual([FRI, "2026-11-28"]);
  });

  it("a typed-only dump (never made a list, or the app was killed) is split for the morning, with stable ids", () => {
    const typed = { ...list([]), text: "Call the dentist\nBuy milk" };
    const split = withTextLines(typed);
    expect(split.items.map((item) => item.text)).toEqual(["Call the dentist", "Buy milk"]);
    expect(withTextLines(typed).items.map((item) => item.id)).toEqual(split.items.map((item) => item.id));
    expect(morningList([typed], FRI)?.items).toHaveLength(2);
    expect(morningList([typed], THU)).toBeNull();
    expect(morningList([list([])], FRI)).toBeNull();
  });

  it("in the morning, the ones ticked first lead, each group as written", () => {
    const rows = morningOrder(list(["A", "B", "C", "D"], ["C", "A"]).items).map((item) => item.text);
    expect(rows).toEqual(["A", "C", "B", "D"]);
  });

  it("is let go once its day has ended (tonight's stays)", () => {
    const lists = [list(["A"]), list(["B"], [], { forDay: "2026-11-28", nightOf: FRI })];
    expect(liveNightLists(lists, FRI)).toBe(lists);
    expect(liveNightLists(lists, "2026-11-28")?.map((l) => l.forDay)).toEqual(["2026-11-28"]);
    expect(liveNightLists(undefined, FRI)).toBeUndefined();
  });

  it("an empty list starts for the night being planned", () => {
    expect(emptyNightList({ forDate: FRI, nightOf: THU }, AT)).toEqual({
      forDay: FRI,
      nightOf: THU,
      text: "",
      items: [],
      source: "local",
      createdAt: AT,
    });
  });
});

describe("Save in the morning", () => {
  it("files the row in Saved for later, tagged for its day, and takes it off the list", () => {
    const state = stateOn(FRI, { nightLists: [list(["Call the dentist", "Buy milk"])] });
    const next = saveNightItem(state, FRI, "n0", AT, FRI);
    expect(next.parkedTasks).toEqual([expect.objectContaining({ text: "Call the dentist", nightFor: FRI })]);
    expect(next.parkedTasks[0].when).toBeUndefined();
    expect(next.nightLists?.[0].items.map((item) => item.text)).toEqual(["Buy milk"]);
    expect(next.nightLists?.[0].taken).toBe(1);
    // The last row gone: nothing is left to decide.
    expect(saveNightItem(next, FRI, "n1", AT, FRI).nightLists).toEqual([]);
  });

  it("keeps a date its words (or the AI) gave, read against the evening it was written", () => {
    const withDates = list(["Dentist on Monday", "Report"], [], { dates: { report: { kind: "by", date: "2026-12-01" } } });
    const state = stateOn(FRI, { nightLists: [withDates] });
    expect(nightItemWhen(withDates, "Dentist on Monday", FRI)).toEqual({ kind: "on", date: "2026-11-30" });
    const next = saveNightItem(saveNightItem(state, FRI, "n0", AT, FRI), FRI, "n1", AT, FRI);
    expect(next.parkedTasks.map((item) => item.when)).toEqual([
      { kind: "on", date: "2026-11-30" },
      { kind: "by", date: "2026-12-01" },
    ]);
    // "tonight" was last night: no date that has passed.
    expect(nightItemWhen(list(["Call mum tonight"]), "Call mum tonight", FRI)).toBeNull();
  });

  it("an item already saved gets the tag instead of a copy", () => {
    const state = stateOn(FRI, { parkedTasks: [parked("buy milk")], nightLists: [list(["Buy milk"])] });
    const next = saveNightItem(state, FRI, "n0", AT, FRI);
    expect(next.parkedTasks).toEqual([expect.objectContaining({ id: "p_buy milk", nightFor: FRI })]);
  });

  it("never pushes an old item out: with Saved for later full, nothing changes", () => {
    const full = Array.from({ length: MAX_PARKED_TASKS }, (_, i) => parked(`Old ${i}`));
    const state = stateOn(FRI, { parkedTasks: full, nightLists: [list(["New"])] });
    expect(saveNightItem(state, FRI, "n0", AT, FRI)).toBe(state);
  });

  it("a row added or saved never comes back: not from a re-sort (after midnight) nor from the typed words", () => {
    const state = stateOn(FRI, { nightLists: [list(["Call the dentist", "Buy milk"])] });
    const saved = saveNightItem(state, FRI, "n0", AT, FRI);
    const held = saved.nightLists![0];
    expect(held.takenTexts).toEqual(["call the dentist"]);
    const resorted = withSortedItems(held, { items: ["Call the dentist", "Buy milk", "Email Sam"], source: "ai" }, "x", (i) => `r${i}`);
    expect(resorted.items.map((item) => item.text)).toEqual(["Buy milk", "Email Sam"]);
    const typed = withTextLines({ ...held, text: "Call the dentist\nBuy milk\nWater plants", sortedText: "" });
    expect(typed.items.map((item) => item.text)).toEqual(["Buy milk", "Water plants"]);
    expect(normalizeNightList(held)?.takenTexts).toEqual(["call the dentist"]);
  });

  it("withoutNightItem on a row that isn't there changes nothing", () => {
    const state = stateOn(FRI, { nightLists: [list(["A"])] });
    expect(withoutNightItem(state, FRI, "missing")).toBe(state);
  });
});

describe("the tag", () => {
  it("shows only on the day it was for", () => {
    expect(isFromLastNight(FRI, FRI)).toBe(true);
    expect(isFromLastNight(FRI, THU)).toBe(false);
    expect(isFromLastNight(FRI, "2026-11-28")).toBe(false);
    expect(isFromLastNight(undefined, FRI)).toBe(false);
  });

  it("Saved for later marks it that day only", () => {
    const items = [parked("Buy milk", { nightFor: FRI })];
    expect(savedItemsView(items, FRI)[0].fromLastNight).toBe(true);
    expect(savedItemsView(items, "2026-11-28")[0].fromLastNight).toBeUndefined();
  });
});

describe("the words", () => {
  it("card, done line, toast, spoken", () => {
    expect(heldLine(list(["A", "B", "C"], ["B"]))).toBe("3 items, 1 marked first");
    expect(heldLine(list(["A"]))).toBe("1 item");
    // Typed words count as rows already.
    expect(heldLine({ ...list([]), text: "half" })).toBe("1 item");
    expect(heldLine({ ...list([]), text: "  " })).toBe("Half-written. Open the list to finish it.");
    expect(nightDoneLine(list(["A", "B", "C", "D", "E", "F"], ["A", "B"]), "tomorrow")).toBe(
      "6 items kept till morning, 2 marked first. In the morning, add what you want to Today or save it for later. The rest is let go.",
    );
    expect(nightToast("tomorrow")).toBe("Your list is waiting for the morning.");
    expect(sortedSpoken(list(["A", "B"]).items)).toBe("2 items. None ticked yet.");
    expect(letGoLabel(list(["A", "B", "C", "D", "E", "F"]))).toBe("Let all 6 go");
    expect(letGoLabel({ ...list(["A"]), taken: 2 })).toBe("Let the rest go");
    expect(letGoQuestion(3)).toBe("Let 3 go?");
    expect(addFirstLabel(2)).toBe("Add the 2 marked first");
    expect(addFirstLabel(1)).toBe("Add the one marked first");
    // More marked than Today has room for: the ones that fit, in order.
    expect(addFirstLabel(2, 3)).toBe("Add the first 2");
    expect(addFirstLabel(1, 2)).toBe("Add the first one");
  });
});

describe("sortNight", () => {
  it("the simple split without the AI, the AI's three first otherwise", async () => {
    const local = await sortNight({ dump: "Call the dentist\nBuy milk", goalTitle: null, useAi: false });
    const long = await sortNight({ dump: Array.from({ length: 30 }, (_, i) => `Thing ${i}`).join("\n"), goalTitle: null, useAi: false });
    expect(long.items).toHaveLength(30);
    expect(local).toEqual({ items: ["Call the dentist", "Buy milk"], source: "local" });
    const request = vi.fn(async () => ({
      picks: ["Call the dentist"],
      parked: ["Buy milk", "call the dentist"],
      source: "ai" as const,
      dates: { "buy milk": { kind: "on" as const, date: FRI } },
    }));
    // A fixed clock: the request gets the whole deadline (no millisecond passes between).
    const ai = await sortNight(
      { dump: "dentist, milk", goalTitle: null, useAi: true, forDay: "Friday", today: THU, timeoutMs: 12_000 },
      request,
      { now: () => 0, sleep: async () => {} },
    );
    expect(ai).toEqual({ items: ["Call the dentist", "Buy milk"], source: "ai", dates: { "buy milk": { kind: "on", date: FRI } } });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ forDay: "Friday", today: THU, openSlots: 3, timeoutMs: 12_000 }),
    );
  });

  it("a dump longer than the AI path can give back is split on the device: no AI call, nothing cut", async () => {
    const dump = Array.from({ length: NIGHT_AI_MAX_ROWS + 1 }, (_, i) => `Thing ${i + 1}`).join("\n");
    expect(aiCanHoldAll(dump)).toBe(false);
    expect(aiCanHoldAll(dump.split("\n").slice(0, NIGHT_AI_MAX_ROWS).join("\n"))).toBe(true);
    const request = vi.fn();
    const sorted = await sortNight({ dump, goalTitle: null, useAi: true }, request);
    expect(request).not.toHaveBeenCalled();
    expect(sorted.source).toBe("local");
    expect(sorted.items).toHaveLength(NIGHT_AI_MAX_ROWS + 1);
  });

  it("a failed AI call falls back to the split (the sheet refunds the free try)", async () => {
    const request = vi.fn(async () => {
      throw new MomentumAiError("network", "offline");
    });
    const instant = { now: () => 0, sleep: async () => {} };
    expect(await sortNight({ dump: "Call the dentist", goalTitle: null, useAi: true }, request, instant)).toEqual({
      items: ["Call the dentist"],
      source: "local",
      missed: "network",
    });
    expect(await sortNight({ dump: "   ", goalTitle: null, useAi: true }, request)).toEqual({ items: [], source: "local" });
  });
});

describe("the night-before reminder", () => {
  const context = (overrides: Partial<ReminderContext> = {}): ReminderContext =>
    ({
      now: new Date(2026, 10, 26, 12, 0),
      today: THU,
      settings: { ...DEFAULT_NOTIFICATIONS },
      permissionState: "granted",
      tasks: [],
      locked: false,
      yesterdayOpen: [],
      draft: null,
      pending: [],
      lastDeliveredAt: null,
      nightBefore: { ...DEFAULT_NIGHT_BEFORE, reminder: true },
      ...overrides,
    }) as ReminderContext;

  it("is off by default and needs notifications", () => {
    expect(nightBeforeReminder(context({ nightBefore: DEFAULT_NIGHT_BEFORE }))).toEqual([]);
    expect(nightBeforeReminder(context({ nightBefore: undefined }))).toEqual([]);
    expect(nightBeforeReminder(context({ permissionState: "denied" }))).toEqual([]);
    expect(nightBeforeReminder(context({ settings: { ...DEFAULT_NOTIFICATIONS, enabled: false } }))).toEqual([]);
  });

  it("goes off at 8:30 PM on the next evenings, never once tonight is kept or closed, no task words", () => {
    const plan = nightBeforeReminder(context());
    expect(plan.map((item) => item.fireAt.getDate())).toEqual([26, 27, 28]);
    expect([plan[0].fireAt.getHours(), plan[0].fireAt.getMinutes()]).toEqual([20, 30]);
    expect(plan[0].kind).toBe(NIGHT_BEFORE_KIND);
    expect(plan[0].id).toContain(`${THU}:${NIGHT_BEFORE_KIND}:2030`);
    expect(plan[0]).toMatchObject({ title: "Tomorrow", body: "Two minutes to get it out of your head?" });
    const kept = nightBeforeReminder(context({ nightBefore: { ...DEFAULT_NIGHT_BEFORE, reminder: true, doneFor: THU } }));
    expect(kept.map((item) => item.fireAt.getDate())).toEqual([27, 28]);
    const closed = nightBeforeReminder(context({ nightBefore: { ...DEFAULT_NIGHT_BEFORE, reminder: true, dismissedFor: THU } }));
    expect(closed.map((item) => item.fireAt.getDate())).toEqual([27, 28]);
    expect(nightBeforeReminder(context({ now: new Date(2026, 10, 26, 21, 0) }))[0].fireAt.getDate()).toBe(27);
  });

  it("a time after midnight goes off early the next day, for the evening before (keyed by it)", () => {
    const night = { ...DEFAULT_NIGHT_BEFORE, reminder: true, reminderMinutes: 60 };
    // Thursday 12:30 AM: Wednesday night's 1 AM is still ahead.
    const plan = nightBeforeReminder(context({ now: new Date(2026, 10, 26, 0, 30), nightBefore: night }));
    expect(plan[0].fireAt).toEqual(new Date(2026, 10, 26, 1, 0));
    expect(plan[0].id).toContain(`${WED}:${NIGHT_BEFORE_KIND}:0100`);
    // Wednesday night kept: that one isn't sent.
    const kept = nightBeforeReminder(
      context({ now: new Date(2026, 10, 26, 0, 30), nightBefore: { ...night, doneFor: WED } }),
    );
    expect(kept[0].fireAt).toEqual(new Date(2026, 10, 27, 1, 0));
  });

  it("the time stays in the evening window", () => {
    expect(clampReminderMinutes(20 * 60 + 30)).toBe(20 * 60 + 30);
    expect(clampReminderMinutes(2 * 60)).toBe(2 * 60);
    expect(clampReminderMinutes(9 * 60)).toBe(3 * 60 + 59);
    expect(clampReminderMinutes(15 * 60)).toBe(18 * 60);
    expect(normalizeNightBefore({ reminderMinutes: 12 * 60 }).reminderMinutes).toBe(18 * 60);
  });

  it("skips a Sunday whose reset notification is planned (one evening nudge is enough)", () => {
    const plan = nightBeforeReminder(
      context({
        now: new Date(2026, 10, 28, 12, 0),
        plus: true,
        sundayReset: { reminder: true, doneWeek: null, dismissedWeek: null, freeIntroWeek: null },
      }),
    );
    expect(plan.map((item) => item.fireAt.getDate())).toEqual([28, 30]);
  });
});

describe("loading saves", () => {
  it("reads a missing or malformed record as the defaults", () => {
    expect(normalizeNightBefore(undefined)).toEqual(DEFAULT_NIGHT_BEFORE);
    expect(normalizeNightBefore({ reminder: "yes", reminderMinutes: 9999, doneFor: "Thursday", reminderAsked: 1 })).toEqual(
      DEFAULT_NIGHT_BEFORE,
    );
    expect(normalizeNightBefore({ reminder: true, reminderMinutes: 21 * 60, doneFor: THU })).toMatchObject({
      reminder: true,
      reminderMinutes: 21 * 60,
      doneFor: THU,
    });
  });

  it("a held list round-trips; bad rows are dropped, never the list; a bad list is dropped, never the save", () => {
    expect(normalizeNightList(list(["A", "B"], ["B"]))).toEqual(list(["A", "B"], ["B"]));
    const extra = { ...list(["A"]), sortedText: "A", taken: 2 };
    expect(normalizeNightList(extra)).toEqual(extra);
    // A beta save's single list is read into the two slots; bad ones go.
    expect(normalizeNightLists(undefined, list(["A"]))).toEqual([list(["A"])]);
    expect(normalizeNightLists([list(["A"]), "bad", list(["B"], [], { forDay: THU, nightOf: WED })])).toEqual([
      list(["B"], [], { forDay: THU, nightOf: WED }),
      list(["A"]),
    ]);
    const messy = normalizeNightList({
      ...list(["A"]),
      items: [{ id: "x", text: "A" }, { id: "y", text: "a" }, { text: "no id" }, { id: "z", text: "   " }, 7],
      dates: { a: { kind: "on", date: "2026-02-30" }, b: { kind: "by", date: FRI } },
      source: "weird",
    });
    expect(messy?.items).toEqual([{ id: "x", text: "A", picked: false }]);
    expect(messy?.dates).toEqual({ b: { kind: "by", date: FRI } });
    expect(messy?.source).toBe("local");
    expect(normalizeNightList({ ...list(["A"]), forDay: "tomorrow" })).toBeNull();
    expect(normalizeNightList("nope")).toBeNull();
  });

  it("an old save loads unchanged; bad night tags are dropped, never the item", () => {
    const loaded = normalizeState(JSON.parse(JSON.stringify(stateOn(THU))))!;
    expect(loaded.nightBefore).toBeUndefined();
    expect(loaded.nightLists).toBeUndefined();
    const saved = JSON.parse(
      JSON.stringify(
        stateOn(THU, {
          parkedTasks: [parked("Buy milk", { nightFor: "not-a-day" }), parked("Call", { nightFor: FRI })],
          tasks: [{ id: "t1", text: "Run", createdAt: AT, carriedOver: false, nightFor: "2026-02-30" }],
          nightBefore: { ...DEFAULT_NIGHT_BEFORE, reminder: true, doneFor: THU },
          nightLists: [list(["Call the dentist"], ["Call the dentist"])],
        }),
      ),
    );
    const back = normalizeState(saved)!;
    expect(back.parkedTasks.map((item) => [item.text, item.nightFor])).toEqual([
      ["Buy milk", undefined],
      ["Call", FRI],
    ]);
    expect(back.tasks[0].nightFor).toBeUndefined();
    expect(back.nightBefore).toMatchObject({ reminder: true, doneFor: THU });
    expect(back.nightLists).toEqual([list(["Call the dentist"], ["Call the dentist"])]);
    expect(normalizeState({ ...saved, nightLists: [{ forDay: 3 }] })!.nightLists).toEqual([]);
    const { nightLists: _lists, ...beta } = saved;
    expect(normalizeState({ ...beta, nightList: list(["Old"]) })!.nightLists).toEqual([list(["Old"])]);
  });
});

// 1.7.1: a dictated paragraph came back as one row cut at 64 characters when
// the AI failed, a long dump lost what didn't fit in one AI answer, and the
// AI got 12 seconds and one try.
describe("1.7.1: sentences, chunks, retry", () => {
  const instant = { now: () => 0, sleep: async () => {} };
  const ai = (picks: string[], parked: string[] = []) => ({ picks, parked, source: "ai" as const });

  it("splits a paragraph into its sentences, but not after an abbreviation, a single letter or before lowercase", () => {
    expect(sentencesOf("Call the dentist. Buy milk! Is the car ok? Done")).toEqual([
      "Call the dentist.",
      "Buy milk!",
      "Is the car ok?",
      "Done",
    ]);
    expect(sentencesOf("See Dr. Lee at 2 p.m. Then gym")).toEqual(["See Dr. Lee at 2 p.m. Then gym"]);
    expect(sentencesOf("Buy approx. ten eggs. Pay 3.50 for parking")).toEqual(["Buy approx. ten eggs.", "Pay 3.50 for parking"]);
    expect(sentencesOf("Email J. Smith. Call mom")).toEqual(["Email J. Smith.", "Call mom"]);
    expect(sentencesOf('He said "go." Then left')).toEqual(['He said "go."', "Then left"]);
    expect(nightLines("One. Two\n\n• Three; ...")).toEqual(["One.", "Two", "Three"]);
  });

  it("the simple split never cuts a row off, and drops spoken filler", () => {
    const runOn =
      "call the dentist buy milk finish the slides and email sarah about the budget and then go to the gym after work if I have time";
    const rows = nightSplit(runOn);
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.every((row) => !row.endsWith("…") && Array.from(row).length <= 64)).toBe(true);
    // Every word is still there.
    const words = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ");
    expect(new Set(words(rows.join(" ")))).toEqual(new Set(words(runOn).filter((w) => !["and", "then"].includes(w))));
    expect(nightSplit("buy milk. call mom. email the boss about the report. pick up dry cleaning today please")).toEqual([
      "Buy milk",
      "Call mom",
      "Email the boss about the report",
      "Pick up dry cleaning today please",
    ]);
    expect(
      nightSplit("Um so I need to, like, call the dentist, and, uh, buy milk, and I should really finish the report"),
    ).toEqual(["Call the dentist", "Buy milk", "Finish the report"]);
    expect(nightSplit("Um, also buy milk.\nTomorrow morning call the vet.\nTomorrow is trash day")).toEqual([
      "Buy milk",
      "Tomorrow morning call the vet",
      "Tomorrow is trash day",
    ]);
    expect(nightSplit("Call mom and um the vet")).toEqual(["Call mom and the vet"]);
    // A long part isn't split at "Dr." or between short things joined by "and"; "Plus size" isn't filler.
    expect(nightSplit("call the office about the bill. ask dr. lee about the blood test results")).toEqual([
      "Call the office about the bill",
      "Ask dr. lee about the blood test results",
    ]);
    expect(nightSplit("Buy salt and pepper and a new desk lamp for the office before the guests come over on Friday")[0]).toMatch(
      /^Buy salt and pepper/,
    );
    expect(nightSplit("Plus size dress return\nCall mom")).toEqual(["Plus size dress return", "Call mom"]);
    expect(nightSplit("Take Jo to the ER for the stitches check")).toEqual(["Take Jo to the ER for the stitches check"]);
  });

  it("the simple split turns a dictated paragraph into rows, not one cut-off row", () => {
    const paragraph =
      "Tomorrow I need to call the dentist about the crown. Finish the quarterly report before the 2pm meeting. Pick up the dry cleaning. I should really go to the gym.";
    expect(nightSplit(paragraph)).toEqual([
      "Call the dentist about the crown",
      "Finish the quarterly report before the 2pm meeting",
      "Pick up the dry cleaning",
      "Go to the gym",
    ]);
    // "So tomorrow, …" comes off; "Tomorrow's meeting" stays.
    expect(nightSplit("So tomorrow, call Sam\nTomorrow's meeting prep")).toEqual(["Call Sam", "Tomorrow's meeting prep"]);
    // A sentence too long for one row is split at its commas instead of cut.
    const long = "Groceries, we're out of milk, eggs, spinach, coffee and bread for the whole week. Call mom";
    expect(nightSplit(long)).toEqual(["Groceries", "We're out of milk", "Eggs", "Spinach", "Coffee and bread for the whole week", "Call mom"]);
    // One short line of commas still splits; a short sentence with a comma among others doesn't.
    expect(nightSplit("dentist, milk, gym")).toEqual(["Dentist", "Milk", "Gym"]);
    expect(nightSplit("Call Sam, then Jo. Buy milk")).toEqual(["Call Sam, then Jo", "Buy milk"]);
  });

  it("a short dump is sent as written, in one request, with the whole deadline", async () => {
    const request = vi.fn(async () => ai(["Call the dentist"], ["Buy milk"]));
    const dump = "Call the dentist. Buy milk";
    const sorted = await sortNight({ dump, goalTitle: null, useAi: true }, request, instant);
    expect(sorted).toEqual({ items: ["Call the dentist", "Buy milk"], source: "ai" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ text: dump, timeoutMs: NIGHT_SORT_TIMEOUT_MS }));
    expect(NIGHT_SORT_TIMEOUT_MS).toBe(30_000);
  });

  it("a long dump goes in even parts, in parallel, in the dump's order, and every thing comes back", async () => {
    const lines = Array.from({ length: 20 }, (_, i) => `Thing ${i + 1}`);
    const dump = lines.join(". ") + ".";
    // 20 lines: two even parts of 10, never 12 + a short tail of 8.
    expect(nightChunks(dump).map((chunk) => chunk.split("\n").length)).toEqual([10, 10]);
    expect(nightChunks(dump).every((chunk) => chunk.split("\n").length <= NIGHT_AI_CHUNK_ROWS)).toBe(true);
    // Each answer gives back its own lines: its first as the pick.
    const request = vi.fn(async ({ text }: { text: string }) => {
      const mine = text.split("\n").map((line) => line.replace(/\.$/, ""));
      return ai([mine[0]], mine.slice(1));
    });
    const sorted = await sortNight({ dump, goalTitle: null, useAi: true }, request, instant);
    expect(request).toHaveBeenCalledTimes(2);
    expect(sorted.source).toBe("ai");
    expect(sorted.missed).toBeUndefined();
    // Every thing, in the dump's order (each part's pick leads its part).
    expect(sorted.items).toEqual(lines);
    // Up to 12 lines go in one request, as written.
    const twelve = Array.from({ length: 12 }, (_, i) => `Thing ${i + 1}.`).join(" ");
    const one = vi.fn(async () => ai(["Thing 1"]));
    await sortNight({ dump: twelve, goalTitle: null, useAi: true }, one, instant);
    expect(one).toHaveBeenCalledWith(expect.objectContaining({ text: twelve }));
  });

  it("a part the AI couldn't sort comes last, as the split reads it; the rest stays sorted, and why is kept", async () => {
    const dump = Array.from({ length: 20 }, (_, i) => `Thing ${i + 1}.`).join(" ");
    const request = vi.fn(async ({ text }: { text: string }) => {
      if (text.includes("Thing 1.")) throw new MomentumAiError("unavailable", "bad", 502);
      return ai(["Thing 11"], ["Thing 12", "Thing 13", "Thing 14", "Thing 15", "Thing 16", "Thing 17", "Thing 18", "Thing 19", "Thing 20"]);
    });
    const sorted = await sortNight({ dump, goalTitle: null, useAi: true }, request, instant);
    // A 502 (a bad answer) isn't retried: the same words would get the same answer.
    expect(request).toHaveBeenCalledTimes(2);
    expect(sorted.source).toBe("ai");
    expect(sorted.missed).toBe("unavailable_502");
    expect(sorted.items).toHaveLength(20);
    // The unsorted part (Things 1–10) is last: "the last few lines are in your own words".
    expect(sorted.items.slice(0, 1)).toEqual(["Thing 11"]);
    expect(sorted.items.slice(-10)).toEqual(Array.from({ length: 10 }, (_, i) => `Thing ${i + 1}`));
  });

  it("a blip is tried once more; a refusal, a used-up limit or the deadline isn't", async () => {
    let calls = 0;
    const flaky = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("Network request failed");
      return ai(["Call the dentist"]);
    });
    expect(await sortNight({ dump: "Call the dentist", goalTitle: null, useAi: true }, flaky, instant)).toEqual({
      items: ["Call the dentist"],
      source: "ai",
    });
    expect(flaky).toHaveBeenCalledTimes(2);
    // A 5xx other than a bad answer is a blip too.
    let fives = 0;
    const flaky5xx = vi.fn(async () => {
      fives += 1;
      if (fives === 1) throw new MomentumAiError("unavailable", "down", 500);
      return ai(["Call the dentist"]);
    });
    expect((await sortNight({ dump: "Call the dentist", goalTitle: null, useAi: true }, flaky5xx, instant)).source).toBe("ai");
    expect(flaky5xx).toHaveBeenCalledTimes(2);
    for (const [kind, status, reason] of [
      ["timeout", null, "timeout"],
      ["busy", 503, "busy_503"],
      ["unavailable", 502, "unavailable_502"],
      ["invalid_response", null, "invalid_response"],
      ["needs_plus", 402, "needs_plus_402"],
      ["rate_limited", 429, "rate_limited_429"],
      ["unauthorized", 401, "unauthorized_401"],
    ] as const) {
      const refused = vi.fn(async () => {
        throw new MomentumAiError(kind, "no", status);
      });
      const sorted = await sortNight({ dump: "Call the dentist", goalTitle: null, useAi: true }, refused, instant);
      expect(refused).toHaveBeenCalledTimes(1);
      expect(sorted).toEqual({ items: ["Call the dentist"], source: "local", missed: reason });
    }
  });

  it("the retry gets what's left of the deadline, and none when too little is left", async () => {
    let now = 0;
    const clock = { now: () => now, sleep: async (ms: number) => void (now += ms) };
    const timeouts: number[] = [];
    const request = vi.fn(async ({ timeoutMs }: { timeoutMs?: number }) => {
      timeouts.push(timeoutMs ?? -1);
      now += 10_000;
      throw new MomentumAiError("unavailable", "down", 500);
    });
    const sorted = await sortNight({ dump: "Call the dentist", goalTitle: null, useAi: true }, request, clock);
    expect(timeouts).toEqual([30_000, 19_600]);
    expect(sorted.missed).toBe("unavailable_500");
    // Most of the deadline gone after the first try: no second.
    now = 0;
    timeouts.length = 0;
    const slow = vi.fn(async () => {
      now += 27_000;
      throw new MomentumAiError("unavailable", "bad", 500);
    });
    await sortNight({ dump: "Call the dentist", goalTitle: null, useAi: true }, slow, clock);
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it("up to NIGHT_AI_MAX_ROWS lines go to the AI; more are split on the device", () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `Thing ${i + 1}`).join("\n");
    expect(NIGHT_AI_MAX_ROWS).toBe(36);
    expect(aiCanHoldAll(lines(36))).toBe(true);
    expect(aiCanHoldAll(lines(37))).toBe(false);
    // A paragraph counts by its sentences; a numbered list by its items, not its markers.
    expect(aiCanHoldAll(Array.from({ length: 37 }, (_, i) => `Thing ${i + 1}.`).join(" "))).toBe(false);
    expect(nightLines("1. Buy milk\n2. Call mom\n3) Email boss")).toEqual(["Buy milk", "Call mom", "Email boss"]);
    expect(aiCanHoldAll(Array.from({ length: 30 }, (_, i) => `${i + 1}. Thing ${i + 1}`).join("\n"))).toBe(true);
  });
  it("no typed words are lost to the sentence split, whatever the text looks like", () => {
    const texts = [
      "Email bob@x.com. Then call Ann",
      "Read example.com/page. Then rest",
      "Wait... Then go",
      "I was thinking... maybe call mom",
      "Mail the U.S. Tax form. Call Élodie. Buy eggs etc. Then rest",
      "Pay 3.50 now. Ok",
      "Dr. Lee at 2 p.m. Fri. Bring forms",
    ];
    const words = (value: string) => value.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    for (const text of texts) {
      expect(words(sentencesOf(text).join(" "))).toBe(words(text));
      expect(words(nightLines(text).join(" "))).toBe(words(text));
    }
    expect(sentencesOf("Pay 3.50 now. Ok")).toEqual(["Pay 3.50 now.", "Ok"]);
    expect(sentencesOf("Email bob@x.com. Then call Ann")).toEqual(["Email bob@x.com.", "Then call Ann"]);
  });

  it("when every request fails, nothing is lost: the whole dump is the split's and the cause is kept", async () => {
    const dump = Array.from({ length: 12 }, (_, i) => `Thing ${i + 1}.`).join(" ");
    const request = vi.fn(async () => {
      throw new MomentumAiError("unavailable", "bad", 502);
    });
    const sorted = await sortNight({ dump, goalTitle: null, useAi: true }, request, instant);
    expect(sorted.source).toBe("local");
    expect(sorted.missed).toBe("unavailable_502");
    expect(sorted.items).toEqual(Array.from({ length: 12 }, (_, i) => `Thing ${i + 1}`));
  });

  it("a retry needs at least 4 seconds left: exactly 4 s retries, 3.999 s doesn't", async () => {
    for (const [spent, calls] of [
      [25_600, 2], // 30_000 - 25_600 - 400 pause = 4_000 left
      [25_601, 1],
    ] as const) {
      let now = 0;
      const clock = { now: () => now, sleep: async (ms: number) => void (now += ms) };
      const request = vi.fn(async () => {
        if (request.mock.calls.length === 1) now += spent;
        throw new MomentumAiError("unavailable", "down", 503);
      });
      await sortNight({ dump: "Call the dentist", goalTitle: null, useAi: true }, request, clock);
      expect(request).toHaveBeenCalledTimes(calls);
    }
  });
});
