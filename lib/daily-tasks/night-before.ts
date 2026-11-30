// The night before (1.7): an evening brain dump for tomorrow that becomes a
// list, held until the morning.
//
// At night nothing is thrown out and nothing is filed: what's typed and the
// list made from it are kept as they are in `state.nightLists` (not in Saved
// for later, not in the draft). Ticking a row only marks it "do first". The
// decision is made in the morning of the day it's for: each row is added to
// Today or saved for later (both tagged `nightFor`, so "From last night"
// shows that day only); whatever is left is let go when the user finishes,
// or when that day ends. Leftovers are never moved into Saved for later.
//
// There are at most two lists, one per day: this morning's (still to
// decide) and tonight's (for tomorrow), so writing tonight's never touches
// this morning's.
//
// Pure, apart from sortNight's AI call (the brain-dump route, no new server).

import {
  cleanTaskText,
  MAX_BRAIN_DUMP_CHARS,
  MAX_TASK_TEXT,
  requestBrainDump,
  stripListMarkers,
  tidyDumpLine,
  type BrainDumpResult,
} from "./ai-helpers";
import { classifyAiFailure, MomentumAiError, type AiFailureKind } from "./ai-status";
import type { MemoryStatsPayload } from "./coach-memory";
import { addDays, fromDateKey, toDateKey } from "./date";
import type { ReminderContext, ReminderPlanItem, ReminderStrategy } from "./reminder-plan";
import { MANAGED_REMINDER_PREFIX } from "./reminders";
import { isDateKey, normalizeWhen, parseLocalWhen } from "./resurface";
import { sundayResetReminder } from "./sunday-reset";
import { parkTasks } from "./task-extras";
import {
  MAX_PARKED_TASKS,
  MAX_TASKS,
  type AppState,
  type NightBeforeState,
  type NightItem,
  type NightList,
  type TaskWhen,
} from "./types";

/** The Today card shows from this hour (local). */
export const NIGHT_BEFORE_HOUR = 18;
/** Until this hour after midnight it is still "last night": the dump plans the day that has just begun. */
export const NIGHT_LATE_HOUR = 4;
/**
 * How long a sort waits for the AI, its one retry included, before the
 * simple split is used. The AI usually answers in 2–4 seconds; this is room
 * for a slow phone connection at night (1.7.1: was 12 seconds).
 */
export const NIGHT_SORT_TIMEOUT_MS = 30_000;
/** A sort this slow says it's still working (and that the words are saved). */
export const NIGHT_SLOW_MS = 5_000;
/** A sort this slow offers "Use a simple split instead". */
export const NIGHT_WAY_OUT_MS = 10_000;
/** A retry is only tried with at least this long left. */
const NIGHT_RETRY_MIN_MS = 4_000;
/** The pause before the retry. */
const NIGHT_RETRY_DELAY_MS = 400;
/** The reminder's default time: 8:30 PM. */
export const NIGHT_REMINDER_DEFAULT_MINUTES = 20 * 60 + 30;
/** The reminder's time stays in the evening window: 6 PM to 3:59 AM. */
export const NIGHT_REMINDER_EARLIEST = NIGHT_BEFORE_HOUR * 60;
export const NIGHT_REMINDER_LATEST = NIGHT_LATE_HOUR * 60 - 1;
/** The notification's `kind` (in its id and data). */
export const NIGHT_BEFORE_KIND = "night_before";
/** Nights ahead the reminder is planned for (rewritten whenever the app is opened). */
const REMINDER_NIGHTS = 3;
/**
 * Rows a list keeps: as many as a dump can hold (every line is at least one
 * character and a separator), so no line typed is ever cut.
 */
export const MAX_NIGHT_ITEMS = Math.ceil(MAX_BRAIN_DUMP_CHARS / 2);
/**
 * Most lines (sentences) sent to the AI in one request: few enough that every
 * thing in them comes back (one answer holds at most 3 picks + 20 more, so a
 * long dump in one request lost the rest; 1.7.1). A dump up to this long is
 * one request; a longer one is split into even parts.
 */
export const NIGHT_AI_CHUNK_ROWS = 12;
/**
 * Requests one sort may make at once (in parallel). Each counts against the
 * server's daily limits (40 per client, 8 free brain dumps), so it stays small.
 */
export const NIGHT_AI_MAX_CHUNKS = 3;
/** Lines the AI path takes; a longer dump is split on the device, nothing cut. */
export const NIGHT_AI_MAX_ROWS = NIGHT_AI_CHUNK_ROWS * NIGHT_AI_MAX_CHUNKS;
/** Lists held at once: this morning's and tonight's. */
export const MAX_NIGHT_LISTS = 2;
/** The typed words are written to the store this long after the last keystroke. */
export const NIGHT_TEXT_SAVE_MS = 450;

/** The tag on the night's items, the day they were for. */
export const FROM_LAST_NIGHT = "From last night";

export const NIGHT_REMINDER_COPY = {
  title: "Tomorrow",
  body: "Two minutes to get it out of your head?",
} as const;

/** Plain words, no em dashes. `{day}` is "tomorrow" or "today" (after midnight). */
export const NIGHT_COPY = {
  cardTitle: "Tomorrow, out of your head",
  cardBody: "Write down what's on your mind. It waits till morning.",
  cardButton: "Plan tomorrow",
  cardButtonToday: "Plan today",
  cardDismiss: "Not tonight",
  heldTitle: "Kept till morning",
  heldOpen: "Open list",
  heldDismiss: "Hide",
  sheetTitle: "Tomorrow",
  sheetTitleToday: "Today",
  writeHint: "Everything on your mind for {day}. One per line is fine. It all waits till morning.",
  writeButton: "Make it a list",
  sorting: "Turning it into a list…",
  reviewTitle: "Your list for the morning",
  reviewHint: "Flag what to do first. Everything waits till morning, flagged or not. You choose then what to add or save.",
  clear: "Clear flags",
  edit: "Edit",
  rowFirst: "Do first",
  keep: "Keep till morning",
  done: "Done",
  nudgeAsk: "Want a reminder to do this each evening at {time}?",
  nudgeYes: "Yes",
  nudgeNo: "No thanks",
  nudgeBlocked: "Notifications are off for Three Today. Turn them on in iOS Settings to get the reminder.",
  seePlus: "See Plus",
  aiMissed: "Couldn't reach smart sorting, so this is a simple split. Your words are all here.",
  aiPartial: "Couldn't tidy all of it, so the last few lines are in your own words. Everything you wrote is saved.",
  sortingSlow: "Still working. Your words are saved.",
  simpleInstead: "Use a simple split instead",
  simpleSplit: "Here's a simple split. Your words are all here.",
  tryAgain: "Try again",
  retryMissed: "Still couldn't tidy the last few lines. Your list is as it was.",
  wayOut: "You can use a simple split instead.",
  empty: "Nothing came out of that. Edit it, or close: it's kept as you wrote it.",
  morningTitle: "Last night's list",
  morningHint: "Add what you want to Today, or save it for later. Anything left is let go at the end of the day.",
  add: "Add",
  save: "Save",
  letRestGo: "Let the rest go",
  confirmBody: "They won't be saved.",
  confirmCancel: "Cancel",
  confirmLetGo: "Let go",
  morningFull: "Today's three are set. Save it for later instead.",
  morningLocked: "Today is set. Save it for later instead.",
  savedFull: "Saved for later is full. Add it to Today, or let it go.",
  /** When Today can't take it either. */
  savedFullOnly: "Saved for later is full.",
} as const;

export const DEFAULT_NIGHT_BEFORE: NightBeforeState = {
  reminder: false,
  reminderMinutes: NIGHT_REMINDER_DEFAULT_MINUTES,
  doneFor: null,
  dismissedFor: null,
  reminderAsked: false,
};

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const dayOrNull = (value: unknown): string | null => (typeof value === "string" && DAY_KEY.test(value) ? value : null);
const looseKey = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

/** A reminder time inside the evening window (6 PM to 3:59 AM): one outside moves to the nearer end. */
export function clampReminderMinutes(minutes: number): number {
  const m = Math.max(0, Math.min(24 * 60 - 1, Math.round(minutes)));
  if (m >= NIGHT_REMINDER_EARLIEST || m <= NIGHT_REMINDER_LATEST) return m;
  return m - NIGHT_REMINDER_LATEST < NIGHT_REMINDER_EARLIEST - m ? NIGHT_REMINDER_LATEST : NIGHT_REMINDER_EARLIEST;
}

/** A saved (or missing, or malformed) record as the app reads it. */
export function normalizeNightBefore(value: unknown): NightBeforeState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return DEFAULT_NIGHT_BEFORE;
  const record = value as Record<string, unknown>;
  const minutes = record.reminderMinutes;
  return {
    reminder: record.reminder === true,
    reminderMinutes:
      typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 0 && minutes < 24 * 60
        ? clampReminderMinutes(minutes)
        : NIGHT_REMINDER_DEFAULT_MINUTES,
    doneFor: dayOrNull(record.doneFor),
    dismissedFor: dayOrNull(record.dismissedFor),
    reminderAsked: record.reminderAsked === true,
  };
}

/** The app state's record, or the defaults (older saves have none). */
export function nightBeforeOf(state: Pick<AppState, "nightBefore">): NightBeforeState {
  return state.nightBefore ?? DEFAULT_NIGHT_BEFORE;
}

/** The app state's lists (older saves have none). */
export function nightListsOf(state: Pick<AppState, "nightLists">): NightList[] {
  return state.nightLists ?? [];
}

const capText = (value: unknown): string =>
  typeof value === "string" ? Array.from(value).slice(0, MAX_BRAIN_DUMP_CHARS).join("") : "";

/**
 * A saved list as the app reads it, or null. Rows are cleaned like tasks (a
 * bad one is dropped, never the list), the text is capped like the brain
 * dump's, and its days and dates must be real.
 */
export function normalizeNightList(value: unknown): NightList | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!isDateKey(record.forDay) || !isDateKey(record.nightOf)) return null;
  const items: NightItem[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(record.items) ? record.items : []) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const text = cleanTaskText(item.text);
    if (!text || typeof item.id !== "string" || !item.id || seen.has(looseKey(text))) continue;
    seen.add(looseKey(text));
    items.push({ id: item.id, text, picked: item.picked === true });
    if (items.length >= MAX_NIGHT_ITEMS) break;
  }
  const dates: Record<string, TaskWhen> = {};
  if (record.dates && typeof record.dates === "object" && !Array.isArray(record.dates)) {
    for (const [key, when] of Object.entries(record.dates as Record<string, unknown>)) {
      const valid = normalizeWhen(when);
      if (valid && key.length <= 200) dates[key] = valid;
    }
  }
  const taken = record.taken;
  const takenTexts = Array.isArray(record.takenTexts)
    ? uniq(record.takenTexts.filter((text): text is string => typeof text === "string").map(looseKey)).slice(0, MAX_NIGHT_ITEMS)
    : [];
  return {
    forDay: record.forDay,
    nightOf: record.nightOf,
    text: capText(record.text),
    items,
    source: record.source === "ai" ? "ai" : "local",
    ...(Object.keys(dates).length > 0 ? { dates } : {}),
    ...(typeof record.sortedText === "string" ? { sortedText: capText(record.sortedText) } : {}),
    ...(typeof taken === "number" && Number.isInteger(taken) && taken > 0 ? { taken: Math.min(taken, 999) } : {}),
    ...(takenTexts.length > 0 ? { takenTexts } : {}),
    createdAt: typeof record.createdAt === "string" ? record.createdAt : "",
  };
}

/** Lists in a list, newest day last, one per day, at most two (the older days go). */
function capLists(lists: NightList[]): NightList[] {
  const byDay = new Map<string, NightList>();
  for (const list of lists) byDay.set(list.forDay, list);
  return [...byDay.values()].sort((a, b) => (a.forDay < b.forDay ? -1 : 1)).slice(-MAX_NIGHT_LISTS);
}

/**
 * The saved lists as the app reads them: `nightLists`, or a 1.7 beta save's
 * single `nightList`. Bad ones are dropped, never the save.
 */
export function normalizeNightLists(value: unknown, legacy?: unknown): NightList[] {
  const raw = Array.isArray(value) ? value : legacy !== undefined && legacy !== null ? [legacy] : [];
  return capLists(raw.map(normalizeNightList).filter((list): list is NightList => list !== null));
}

/** The lists with `list` in place of the one for its day (or added). */
export function withNightList(lists: NightList[], list: NightList): NightList[] {
  return capLists([...lists.filter((other) => other.forDay !== list.forDay), list]);
}

/** The day a night dump plans (`forDate`) and the evening it belongs to (`nightOf`). */
export interface NightTarget {
  forDate: string;
  nightOf: string;
}

/**
 * Which day a dump now plans, or null outside the evening. From 6 PM (or
 * earlier once today is closed) it plans tomorrow; after midnight and before
 * 4 AM it is still last night, planning the day that has just begun. The
 * sheet captures this when it opens, so writing on at 12:03 still plans the
 * day that was "tomorrow" at 11:58.
 */
export function nightTarget(today: string, hour: number, dayClosed = false): NightTarget | null {
  if (hour < NIGHT_LATE_HOUR) return { forDate: today, nightOf: addDays(today, -1) };
  if (hour >= NIGHT_BEFORE_HOUR || dayClosed) return { forDate: addDays(today, 1), nightOf: today };
  return null;
}

/** "tomorrow", or "today" when the dump is after midnight (it plans the day that has begun). */
export function dayWord(target: NightTarget, today: string): "tomorrow" | "today" {
  return target.forDate === today ? "today" : "tomorrow";
}

/** The list for `forDay`, if there is one. */
export function listFor(lists: NightList[] | null | undefined, forDay: string): NightList | null {
  return lists?.find((list) => list.forDay === forDay) ?? null;
}

/** Something was written: typed text, or a list made from it. */
export function hasContent(list: NightList | null | undefined): boolean {
  return Boolean(list && (list.items.length > 0 || list.text.trim()));
}

/**
 * The typed words have moved on from the rows (Edit, then closed without
 * making the list again), or were never made into rows. A list from before
 * `sortedText` with rows counts as made from its words.
 */
export function textAhead(list: NightList): boolean {
  if (!list.text.trim()) return false;
  return list.sortedText !== undefined ? list.text !== list.sortedText : list.items.length === 0;
}

/** Words a period can follow without ending a sentence ("Dr. Lee", "2 p.m. call"). */
const ABBREVIATIONS = new Set([
  "dr", "mr", "mrs", "ms", "st", "jr", "sr", "vs", "e.g", "i.e", "a.m", "p.m",
  "approx", "appt", "dept", "mt", "ft", "ave", "inc", "co", "ltd",
]);

/** The period after `word` doesn't end a sentence that goes on with `next`. */
function periodContinues(word: string, next: string): boolean {
  if (ABBREVIATIONS.has(word) || /^[a-z]$/i.test(word)) return true;
  // "U.S. Bank": dotted letters.
  if (/^(?:\p{L}\.)+\p{L}$/u.test(word)) return true;
  // "No. 5", but "Say no. Then…" ends.
  return word === "no" && /\d/.test(next);
}

/**
 * A line as its sentences ("Call the dentist. Buy milk." is two). A period
 * or an ellipsis ends one only before a capital, a digit or a quote, and a
 * period never after an abbreviation, a single letter or dotted letters;
 * "!" and "?" always do.
 */
export function sentencesOf(line: string): string[] {
  const out: string[] = [];
  const end = /[.!?…]+["'”’)]?\s+/g;
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = end.exec(line)) !== null) {
    const after = match.index + match[0].length;
    const next = line.charAt(after);
    if (!/[!?]/.test(match[0])) {
      if (!/[\p{Lu}\p{N}"“'‘(]/u.test(next)) continue;
      if (/^\.["'”’)]?\s/.test(match[0])) {
        const word = (/(\S+)$/.exec(line.slice(start, match.index))?.[1] ?? "").replace(/^[("'“‘]+/, "").toLowerCase();
        if (periodContinues(word, next)) continue;
      }
    }
    out.push(line.slice(start, after).trim());
    start = after;
  }
  out.push(line.slice(start).trim());
  return out.filter(Boolean);
}

/**
 * The dump's lines as written, one per line, bullet, semicolon or sentence
 * (a list marker like "1." comes off first): what the AI is sent, a few at a
 * time, and what the split starts from. A line of only punctuation is no line.
 */
export function nightLines(text: string): string[] {
  return text
    .split(/\r?\n|;|•/)
    .map((line) => stripListMarkers(line).trim())
    .flatMap(sentencesOf)
    .filter((line) => /[^\s\p{P}]/u.test(line));
}

/** Spoken filler at the start of a part: "um", "so", "okay", or "like," / "I guess," with a comma. */
const NIGHT_FILLER =
  /^(?:(?:um+|uh+|er+|erm|hmm+|so|ok(?:ay)?|oh|and|also|then)(?:\s*,\s*|\s+)|(?:like|well|plus|i guess|i think|you know|anyway)\s*,\s*)+/i;
/** "um" / "uh" inside a sentence (not "er": "the ER"). */
const MID_FILLER = /,?\s+(?:um+|uh+)\b,?/gi;
/** "Tomorrow, …" / "Tomorrow I need to …": the lead-in a dump starts with (first part only). */
const NIGHT_LEAD = /^(?:for\s+)?tomorrow(?:\s*,\s*|\s+(?=(?:i|we)\b))/i;
/** A part that is only filler ("um", or "I need to" cut off by a comma): no row. */
const ONLY_FILLER =
  /^(?:um+|uh+|er+|erm|hmm+|like|and|so|then|also|oh|well|maybe|ok(?:ay)?|i guess|i think|you know|anyway|tomorrow|yeah|(?:(?:i|we)\s+)?(?:really\s+)?(?:need|have|want|should|must|gotta)(?:\s+to)?)$/i;
/** A part at its periods, in any case ("buy milk. call mom"), but not after "Dr." or "p.m.". */
function atPeriods(part: string): string[] {
  const pieces: string[] = [];
  for (const piece of part.split(/\.\s+/)) {
    const last = pieces[pieces.length - 1];
    const word = last === undefined ? "" : (/(\S+)$/.exec(last)?.[1] ?? "").toLowerCase();
    if (last !== undefined && periodContinues(word, piece.charAt(0))) pieces[pieces.length - 1] = `${last}. ${piece}`;
    else pieces.push(piece);
  }
  return pieces;
}
/** Where a part too long for one row is split: a period, a spoken "and then", then "and". */
const RUN_ON_BREAKS: ((part: string) => string[])[] = [
  atPeriods,
  (part) => part.split(/\s+(?:and then|and also|then|also|plus)\s+/i),
  (part) => part.split(/\s+and\s+/i),
];
/** A plain "and" splits only between things of two words or more ("salt and pepper" stays). */
const wordsIn = (text: string) => text.trim().split(/\s+/).length;

/** A part longer than a row, split where it can be, else wrapped at words: never cut off. */
function fitRow(part: string): string[] {
  if (Array.from(part).length <= MAX_TASK_TEXT) return [part];
  for (const [index, brk] of RUN_ON_BREAKS.entries()) {
    const pieces = brk(part).filter((piece) => piece.trim());
    if (pieces.length < 2) continue;
    if (index === RUN_ON_BREAKS.length - 1 && pieces.some((piece) => wordsIn(piece) < 2)) continue;
    return pieces.flatMap(fitRow);
  }
  const rows: string[] = [];
  let row = "";
  for (const word of part.split(/\s+/)) {
    if (row && Array.from(`${row} ${word}`).length > MAX_TASK_TEXT) {
      rows.push(row);
      row = word;
    } else {
      row = row ? `${row} ${word}` : word;
    }
  }
  if (row) rows.push(row);
  return rows;
}

/**
 * The on-device split, as the brain dump's but with room for a long dump
 * (MAX_NIGHT_ITEMS): lines, bullets, semicolons and sentences; one line of
 * commas, or a sentence too long for one row, at its commas; spoken filler
 * dropped. Nothing typed is cut off at a row's length: a part still too long
 * is split at a period or "and then" / "and", else wrapped at a word.
 */
export function nightSplit(text: string): string[] {
  const lines = nightLines(text);
  const parts = lines.flatMap((line) =>
    (lines.length === 1 || Array.from(line).length > MAX_TASK_TEXT) && line.includes(",") ? line.split(",") : [line],
  );
  const rows = parts.flatMap((part, index) => {
    let cleaned = part.replace(MID_FILLER, "").trim().replace(NIGHT_FILLER, "");
    if (index === 0) cleaned = cleaned.replace(NIGHT_LEAD, "").replace(NIGHT_FILLER, "");
    const tidy = tidyDumpLine(cleaned);
    if (!tidy || ONLY_FILLER.test(tidy)) return [];
    return fitRow(tidy).map((row) => tidyDumpLine(row) || row);
  });
  return uniq(rows.map((row) => cleanTaskText(row)).filter((row): row is string => row !== null)).slice(0, MAX_NIGHT_ITEMS);
}

/**
 * The AI path can take this dump (at most NIGHT_AI_MAX_CHUNKS requests of
 * NIGHT_AI_CHUNK_ROWS lines). A longer one is split on the device instead (no
 * AI call, no free sort spent), so nothing is cut.
 */
export function aiCanHoldAll(dump: string): boolean {
  return nightLines(dump).length <= NIGHT_AI_MAX_ROWS;
}

/** The dump's lines in even parts of at most NIGHT_AI_CHUNK_ROWS lines (no short tail on its own). */
export function nightChunks(dump: string): string[] {
  const lines = nightLines(dump);
  const count = Math.max(1, Math.ceil(lines.length / NIGHT_AI_CHUNK_ROWS));
  const size = Math.max(1, Math.ceil(lines.length / count));
  const chunks: string[] = [];
  for (let i = 0; i < lines.length; i += size) chunks.push(lines.slice(i, i + size).join("\n"));
  return chunks;
}

/** A short stable id for a line (same words, same id), so the screen and the store agree without saving first. */
function lineId(forDay: string, text: string): string {
  let hash = 5381;
  for (const ch of looseKey(text)) hash = ((hash * 33) ^ ch.codePointAt(0)!) >>> 0;
  return `night_${forDay}_${hash.toString(36)}`;
}

/**
 * The rows with the lines typed since they were made added at the end (as
 * the on-device split reads them), keeping every existing row, its id and
 * its tick. Nothing typed is ever lost: a dump never made into a list, or
 * words added after Edit, become rows. Lines that were already there when
 * the rows were made aren't added again (the AI may have reworded them).
 * Unchanged when the text is the rows' own.
 */
export function withTextLines(list: NightList): NightList {
  if (!textAhead(list)) return list;
  const have = new Set([
    ...list.items.map((item) => looseKey(item.text)),
    ...(list.sortedText ? nightSplit(list.sortedText).map(looseKey) : []),
    // Already added or saved this morning: never a row again.
    ...(list.takenTexts ?? []),
  ]);
  const added = nightSplit(list.text)
    .filter((text) => !have.has(looseKey(text)))
    .map((text) => ({ id: lineId(list.forDay, text), text, picked: false }));
  const items = [...list.items, ...added].slice(0, MAX_NIGHT_ITEMS);
  return { ...list, items, sortedText: list.text };
}

export type NightCardKind = "prompt" | "held";

/**
 * The evening's Today card: the prompt, or "Kept till morning" once
 * something is held for the night's day. Nothing once it was closed for the
 * night, during first run, or while the Sunday reset's card is up (the
 * bigger version of the same thing). After midnight a held list is the
 * morning card's (it's for today), so this card steps back.
 */
export function showsNightCard(input: {
  target: NightTarget | null;
  today: string;
  record: NightBeforeState;
  lists: NightList[] | null | undefined;
  firstRunActive: boolean;
  sundayCardShowing: boolean;
}): NightCardKind | null {
  const { target, record } = input;
  if (!target || input.firstRunActive || input.sundayCardShowing) return null;
  if (record.dismissedFor === target.nightOf) return null;
  if (target.forDate === input.today && morningList(input.lists, input.today)) return null;
  return hasContent(listFor(input.lists, target.forDate)) ? "held" : "prompt";
}

/** The morning's list: the one for today, with rows left (typed lines included). */
export function morningList(lists: NightList[] | null | undefined, today: string): NightList | null {
  const held = listFor(lists, today);
  if (!held) return null;
  const full = withTextLines(held);
  return full.items.length > 0 ? full : null;
}

/** The rows in the morning's order: the ones ticked "do first" lead, each group as written. */
export function morningOrder(items: NightItem[]): NightItem[] {
  return [...items.filter((item) => item.picked), ...items.filter((item) => !item.picked)];
}

/** The tag shows on the day the item was for, and on no other. */
export function isFromLastNight(nightFor: string | undefined, today: string): boolean {
  return Boolean(nightFor) && nightFor === today;
}

/** The lists whose day hasn't ended (the rollover lets the rest go). */
export function liveNightLists(lists: NightList[] | undefined, today: string): NightList[] | undefined {
  if (!lists || lists.every((list) => list.forDay >= today)) return lists;
  return lists.filter((list) => list.forDay >= today);
}

function uniq(texts: string[]): string[] {
  const seen = new Set<string>();
  return texts.filter((text) => {
    const key = looseKey(text);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface NightSort {
  /** The list, the AI's suggested three first. Nothing is ticked by it. */
  items: string[];
  source: "ai" | "local";
  /** Dates the AI read from the dump (1.6 F), keyed like parkTasks looks them up. */
  dates?: Record<string, TaskWhen>;
  /**
   * Why the AI wasn't used for all of it ("timeout", "unavailable_502", …),
   * when it was asked: with source "local" none of it was sorted, with "ai"
   * only part (those lines are the simple split's). For analytics, never shown.
   */
  missed?: string;
}

/**
 * A failure worth one more try: a dropped connection or a 5xx, not a refusal
 * (401/402/429), "busy" (the server's daily cap), a bad answer (502: the same
 * words would likely get the same answer) or the deadline.
 */
export function retriesAfter(error: unknown): boolean {
  const kind: AiFailureKind = classifyAiFailure(error);
  if (kind === "network") return true;
  return kind === "unavailable" && !(error instanceof MomentumAiError && error.status === 502);
}

/** A failure as one short id for analytics: the kind, and the HTTP status when there was one. */
function missedReason(error: unknown): string {
  const kind = classifyAiFailure(error);
  return error instanceof MomentumAiError && error.status ? `${kind}_${error.status}` : kind;
}

type NightAsk = { result: BrainDumpResult } | { missed: string };

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The dump as a list: the brain-dump route with `forDay` (as the Sunday
 * reset's sort), a few lines per request so every thing comes back, each
 * request tried twice on a blip within one deadline; else the on-device
 * split. Never throws. Lines whose request failed are the split's, so
 * nothing typed is lost.
 */
export async function sortNight(
  params: {
    dump: string;
    /** The weekday planned ("Thursday"); left out when it is the store's day. */
    forDay?: string;
    /** The store's day: sent (Plus) so the AI can date items. */
    today?: string;
    goalTitle: string | null;
    stats?: MemoryStatsPayload | null;
    useAi: boolean;
    /** The whole sort's deadline, retries included (default NIGHT_SORT_TIMEOUT_MS). */
    timeoutMs?: number;
  },
  request: typeof requestBrainDump = requestBrainDump,
  clock: { now: () => number; sleep: (ms: number) => Promise<void> } = { now: Date.now, sleep: pause },
): Promise<NightSort> {
  const dump = params.dump.trim();
  if (!dump) return { items: [], source: "local" };
  const local = (): NightSort => ({ items: nightSplit(dump), source: "local" });
  if (!params.useAi || !aiCanHoldAll(dump)) return local();
  const deadline = clock.now() + (params.timeoutMs ?? NIGHT_SORT_TIMEOUT_MS);
  const ask = async (text: string): Promise<NightAsk> => {
    let missed = "timeout";
    for (let attempt = 0; attempt < 2; attempt++) {
      const left = deadline - clock.now();
      if (left <= 0 || (attempt > 0 && left < NIGHT_RETRY_MIN_MS)) break;
      try {
        const result = await request({
          text,
          openSlots: MAX_TASKS,
          goalTitle: params.goalTitle,
          stats: params.stats ?? null,
          ...(params.forDay ? { forDay: params.forDay } : {}),
          ...(params.today ? { today: params.today } : {}),
          timeoutMs: left,
        });
        return result.source === "ai" ? { result } : { missed: "no_ai" };
      } catch (error) {
        missed = missedReason(error);
        if (!retriesAfter(error)) break;
        if (attempt === 0) await clock.sleep(NIGHT_RETRY_DELAY_MS);
      }
    }
    return { missed };
  };
  // A short dump goes as written (as before); a longer one in even parts.
  const chunks = nightLines(dump).length <= NIGHT_AI_CHUNK_ROWS ? [dump] : nightChunks(dump);
  const answers = await Promise.all(chunks.map(ask));
  // In the dump's order, each part's picks first; a part the AI couldn't
  // sort comes last, as the split reads it ("the last few lines").
  const sortedRows: string[] = [];
  const unsorted: string[] = [];
  const dates: Record<string, TaskWhen> = {};
  let missed: string | undefined;
  answers.forEach((answer, index) => {
    if ("result" in answer) {
      sortedRows.push(...answer.result.picks, ...answer.result.parked);
      // The first part to date an item wins, as the first row with its words does.
      for (const [key, when] of Object.entries(answer.result.dates ?? {})) if (!(key in dates)) dates[key] = when;
    } else {
      missed ??= answer.missed;
      unsorted.push(...nightSplit(chunks[index]));
    }
  });
  if (sortedRows.length === 0) return { ...local(), ...(missed ? { missed } : {}) };
  return {
    items: uniq([...sortedRows, ...unsorted]).slice(0, MAX_NIGHT_ITEMS),
    source: "ai",
    ...(Object.keys(dates).length > 0 ? { dates } : {}),
    ...(missed ? { missed } : {}),
  };
}

/** A new, empty list for the night being planned. */
export function emptyNightList(target: NightTarget, at: string): NightList {
  return { forDay: target.forDate, nightOf: target.nightOf, text: "", items: [], source: "local", createdAt: at };
}

/**
 * The list after a (re)sort of `sortedText`: the new rows in their order; one
 * the user had already ticked keeps its tick and id (Edit, then Make it a
 * list again, never loses a choice).
 */
export function withSortedItems(
  list: NightList,
  sort: NightSort,
  sortedText: string,
  makeId: (index: number) => string,
): NightList {
  const before = new Map(list.items.map((item) => [looseKey(item.text), item]));
  // A row already added or saved (re-sorting after midnight) doesn't come back.
  const taken = new Set(list.takenTexts ?? []);
  const items = uniq(sort.items.map((text) => cleanTaskText(text) ?? "").filter(Boolean))
    .filter((text) => !taken.has(looseKey(text)))
    .slice(0, MAX_NIGHT_ITEMS)
    .map((text, index) => {
      const had = before.get(looseKey(text));
      return had ? { ...had, text } : { id: makeId(index), text, picked: false };
    });
  const { dates: _old, ...rest } = list;
  return { ...rest, items, sortedText, source: sort.source, ...(sort.dates ? { dates: sort.dates } : {}) };
}

/** A row's soft date when it's added or saved: the AI's or its own words', read against the evening, if not past. */
export function nightItemWhen(list: NightList, text: string, today: string): TaskWhen | null {
  const read = list.dates?.[looseKey(text)] ?? parseLocalWhen(text, list.nightOf);
  return normalizeWhen(read, today);
}

/** The state with the list for `forDay` changed (gone when `change` gives null). */
function updateList(state: AppState, forDay: string, change: (list: NightList) => NightList | null): AppState {
  const lists = nightListsOf(state);
  const list = listFor(lists, forDay);
  if (!list) return state;
  const next = change(list);
  const others = lists.filter((other) => other.forDay !== forDay);
  return { ...state, nightLists: next ? withNightList(others, next) : others };
}

/** The day's list without one row, counted as taken (the list goes once the last is gone). */
export function withoutNightItem(state: AppState, forDay: string, id: string): AppState {
  const list = listFor(nightListsOf(state), forDay);
  if (!list || !list.items.some((item) => item.id === id)) return state;
  const gone = list.items.find((item) => item.id === id)!;
  return updateList(state, forDay, (current) => {
    const items = current.items.filter((item) => item.id !== id);
    const takenTexts = uniq([...(current.takenTexts ?? []), looseKey(gone.text)]);
    return items.length > 0 ? { ...current, items, taken: (current.taken ?? 0) + 1, takenTexts } : null;
  });
}

/**
 * "Save" on a morning row: into Saved for later with its date (if it has
 * one) and the night's tag; one already saved under the same words gets the
 * tag instead of a copy. Never pushes an old item out: with Saved for later
 * full, nothing changes (the row stays).
 */
export function saveNightItem(state: AppState, forDay: string, id: string, at: string, today: string): AppState {
  const list = listFor(nightListsOf(state), forDay);
  const item = list?.items.find((row) => row.id === id);
  if (!list || !item) return state;
  const key = looseKey(item.text);
  const existing = state.parkedTasks.find((parked) => looseKey(parked.text) === key);
  if (existing) {
    const parkedTasks = state.parkedTasks.map((parked) => (parked === existing ? { ...parked, nightFor: list.forDay } : parked));
    return withoutNightItem({ ...state, parkedTasks }, forDay, id);
  }
  if (state.parkedTasks.length >= MAX_PARKED_TASKS) return state;
  const when = nightItemWhen(list, item.text, today);
  const before = new Set(state.parkedTasks.map((parked) => parked.id));
  const parked = parkTasks(state, [item.text], at, when ? { [key]: when } : undefined, { today });
  // Skipped (it's on Today already): the row has nothing left to do either way.
  const parkedTasks = parked.parkedTasks.map((row) => (before.has(row.id) ? row : { ...row, nightFor: list.forDay }));
  return withoutNightItem({ ...parked, parkedTasks }, forDay, id);
}

/** "6 items, 2 marked first" (or that it's half-written). */
export function heldLine(list: NightList): string {
  const rows = withTextLines(list).items;
  if (rows.length === 0) return "Half-written. Open the list to finish it.";
  const count = `${rows.length} ${rows.length === 1 ? "item" : "items"}`;
  const first = rows.filter((item) => item.picked).length;
  return first > 0 ? `${count}, ${first} marked first` : count;
}

/** The done step's line. */
export function nightDoneLine(list: NightList, day: "tomorrow" | "today"): string {
  const count = list.items.length;
  const first = list.items.filter((item) => item.picked).length;
  const what = `${count} ${count === 1 ? "item" : "items"}`;
  const marked = first > 0 ? `, ${first} marked first` : "";
  return day === "today"
    ? `${what} kept${marked}. They're on Today now: add what you want or save it for later. The rest is let go at the end of the day.`
    : `${what} kept till morning${marked}. In the morning, add what you want to Today or save it for later. The rest is let go.`;
}

/** What VoiceOver hears once it's kept. */
export function nightDoneSpoken(list: NightList, day: "tomorrow" | "today"): string {
  const count = list.items.length;
  return `${count} ${count === 1 ? "item" : "items"} kept for ${day === "today" ? "today" : "the morning"}.`;
}

/** The toast on Today after Done. */
export function nightToast(day: "tomorrow" | "today"): string {
  return day === "today" ? "Your list is on Today." : "Your list is waiting for the morning.";
}

/** "6 items. None ticked yet." after sorting. */
export function sortedSpoken(items: NightItem[]): string {
  if (items.length === 0) return "Nothing came out of that.";
  const first = items.filter((item) => item.picked).length;
  return `${items.length} ${items.length === 1 ? "item" : "items"}. ${first > 0 ? `${first} ticked first.` : "None ticked yet."}`;
}

/** The morning's finishing button: "Let all 6 go" until something was taken, then "Let the rest go". */
export function letGoLabel(list: NightList): string {
  return (list.taken ?? 0) > 0 ? NIGHT_COPY.letRestGo : `Let all ${list.items.length} go`;
}

/** Its confirm: "Let 3 go?" */
export function letGoQuestion(count: number): string {
  return `Let ${count} go?`;
}

/**
 * "Add the 2 marked first"; with more marked than Today has room for, "Add
 * the first 2" (the ones that fit, in order).
 */
export function addFirstLabel(count: number, marked = count): string {
  if (marked > count) return count === 1 ? "Add the first one" : `Add the first ${count}`;
  return count === 1 ? "Add the one marked first" : `Add the ${count} marked first`;
}

/** 8:30 PM (en-US, like the rest of the app's reminder copy). */
export function reminderTimeLabel(minutes: number): string {
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${String(minute).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
}

/**
 * The night-before notification (free and Plus, off by default): at the
 * chosen time on each of the next few evenings (a time after midnight goes
 * off early the next day, for that evening), skipping an evening already
 * kept ("Keep till morning") or closed ("Not tonight"), and a Sunday whose
 * reset notification is already planned. Keyed by the evening (`nightOf`).
 * No task words. The store leaves `nightBefore` out during first run.
 * fitPlanToLimit still decides whether they fit under iOS's 64.
 */
export function nightBeforeReminder(context: ReminderContext): ReminderPlanItem[] {
  const record = context.nightBefore;
  if (!record || !record.reminder) return [];
  if (!context.settings.enabled || context.permissionState !== "granted") return [];
  const { now } = context;
  const sunday = sundayResetReminder(context);
  const sundayKey = sunday ? toDateKey(sunday.fireAt) : null;
  const minutes = clampReminderMinutes(record.reminderMinutes);
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  const afterMidnight = hour < NIGHT_LATE_HOUR;
  const hhmm = `${String(hour).padStart(2, "0")}${String(minute).padStart(2, "0")}`;
  const out: ReminderPlanItem[] = [];
  // From yesterday evening: a 1 AM reminder for last night may still be ahead.
  for (let offset = -1; offset < REMINDER_NIGHTS; offset++) {
    const evening = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    const at = new Date(evening.getFullYear(), evening.getMonth(), evening.getDate() + (afterMidnight ? 1 : 0));
    at.setHours(hour, minute, 0, 0);
    if (at.getTime() <= now.getTime()) continue;
    const nightOf = toDateKey(evening);
    if (record.doneFor === nightOf || record.dismissedFor === nightOf || nightOf === sundayKey) continue;
    out.push({
      id: `${MANAGED_REMINDER_PREFIX}${nightOf}:${NIGHT_BEFORE_KIND}:${hhmm}`,
      fireAt: at,
      title: NIGHT_REMINDER_COPY.title,
      body: NIGHT_REMINDER_COPY.body,
      kind: NIGHT_BEFORE_KIND,
      interruptionLevel: "active",
    });
    if (out.length >= REMINDER_NIGHTS) break;
  }
  return out;
}

/** `strategy`'s plan plus the night-before notifications, when they're due. */
export function withNightBefore(strategy: ReminderStrategy): ReminderStrategy {
  return async (context) => {
    const plan = await strategy(context);
    const ids = new Set(plan.map((item) => item.id));
    const extra = nightBeforeReminder(context).filter((item) => !ids.has(item.id));
    return extra.length > 0 ? [...plan, ...extra] : plan;
  };
}

/** "Thursday" for the AI's `forDay`. */
export function weekdayFor(day: string): string {
  return fromDateKey(day).toLocaleDateString("en-US", { weekday: "long" });
}
