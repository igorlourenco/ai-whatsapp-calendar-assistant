import { and, asc, eq, inArray } from "drizzle-orm";

import { matchTitles, normText } from "./calendar/store";
import type { Db } from "./db/client";
import { routineLog, routines, type Routine, type RoutinePeriod } from "./db/schema";
import { hhmmToMinutes, weekdayOf } from "./time";

/*
 * Daily routine: the fixed parts of the user's day ("academia seg a sex 7h",
 * "ler à noite todo dia"). Unlike tasks they never become overdue: each day
 * has its own done/not-done, and tomorrow starts clean.
 */

export const PERIODS: Record<RoutinePeriod, { label: string; emoji: string; start: string }> = {
  morning: { label: "manhã", emoji: "🌅", start: "06:00" },
  afternoon: { label: "tarde", emoji: "🌤️", start: "12:00" },
  evening: { label: "noite", emoji: "🌙", start: "18:00" },
};

/** Which part of the day an HH:mm falls in. */
export function periodOf(hhmm: string): RoutinePeriod {
  if (hhmm < PERIODS.afternoon.start) return "morning";
  if (hhmm < PERIODS.evening.start) return "afternoon";
  return "evening";
}

export type RoutineInput = { title: string; days: number[]; time?: string | null; period?: RoutinePeriod | null };

export const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
export const WEEKDAYS = [1, 2, 3, 4, 5];
export const WEEKENDS = [0, 6];

/** Sorted, deduped, in range; empty → every day. */
export function normDays(days: number[]): number[] {
  const out = [...new Set(days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
  return out.length ? out : EVERY_DAY;
}

/** Same title can repeat at other times ("ler" morning, afternoon, evening), so the slot is part of the id. */
export function routineId(sourceMessageId: string | null | undefined, title: string, slot: string | null = null): string {
  return sourceMessageId ? `routine:${sourceMessageId}:${normText(title)}${slot ? `:${slot}` : ""}` : `routine:${crypto.randomUUID()}`;
}

export async function getRoutine(db: Db, id: string): Promise<Routine | null> {
  const [row] = await db.select().from(routines).where(eq(routines.id, id)).limit(1);
  return row ?? null;
}

/** Insert (or no-op on retry). Returns the stored row. */
export async function createRoutine(db: Db, id: string, input: RoutineInput): Promise<Routine> {
  await db
    .insert(routines)
    .values({
      id,
      title: input.title,
      days: normDays(input.days),
      time: input.time ?? null,
      period: input.time ? null : (input.period ?? null),
    })
    .onConflictDoNothing();
  const row = await getRoutine(db, id);
  if (!row) throw new Error(`routine ${id} not found after insert`);
  return row;
}

export type RoutinePatch = { title?: string; days?: number[]; time?: string | null; period?: RoutinePeriod | null };

/** An exact time replaces the period and vice versa. */
export async function updateRoutine(db: Db, id: string, patch: RoutinePatch): Promise<Routine | null> {
  const cur = await getRoutine(db, id);
  if (!cur) return null;
  let { time, period } = cur;
  if (patch.time !== undefined) {
    time = patch.time;
    if (time) period = null;
  }
  if (patch.period !== undefined && !patch.time) {
    period = patch.period;
    if (period) time = null;
  }
  await db
    .update(routines)
    .set({ title: patch.title ?? cur.title, days: patch.days ? normDays(patch.days) : cur.days, time, period })
    .where(eq(routines.id, id));
  return getRoutine(db, id);
}

export async function deleteRoutine(db: Db, id: string): Promise<boolean> {
  const res = await db.delete(routines).where(eq(routines.id, id)).returning({ id: routines.id });
  await db.delete(routineLog).where(eq(routineLog.routineId, id));
  return res.length > 0;
}

/** Sort key in minutes: exact time, or the start of its part of the day (before timed items there); any time → last. */
function sortKey(r: Pick<Routine, "time" | "period">): number {
  if (r.time) return hhmmToMinutes(r.time);
  if (r.period) return hhmmToMinutes(PERIODS[r.period].start) - 0.5;
  return 24 * 60;
}

export function byTime(a: Routine, b: Routine): number {
  return sortKey(a) - sortKey(b) || a.createdAt.getTime() - b.createdAt.getTime();
}

export async function listRoutines(db: Db): Promise<Routine[]> {
  return (await db.select().from(routines).orderBy(asc(routines.createdAt))).sort(byTime);
}

/** The routine of a local day, in time order. */
export async function routinesOn(db: Db, day: string): Promise<Routine[]> {
  const wd = weekdayOf(day);
  return (await listRoutines(db)).filter((r) => r.days.includes(wd));
}

/** Ids of routines done on `day`. */
export async function doneOn(db: Db, day: string, ids?: string[]): Promise<Set<string>> {
  const where = ids ? and(eq(routineLog.localDate, day), inArray(routineLog.routineId, ids)) : eq(routineLog.localDate, day);
  const rows = await db.select({ id: routineLog.routineId }).from(routineLog).where(where);
  return new Set(rows.map((r) => r.id));
}

export async function markDone(db: Db, id: string, day: string): Promise<void> {
  await db.insert(routineLog).values({ routineId: id, localDate: day }).onConflictDoNothing();
}

export async function unmarkDone(db: Db, id: string, day: string): Promise<void> {
  await db.delete(routineLog).where(and(eq(routineLog.routineId, id), eq(routineLog.localDate, day)));
}

const STOP = new Set(["a", "o", "as", "os", "de", "da", "do", "das", "dos", "com", "e", "na", "no", "pra", "para", "minha", "meu", "rotina"]);

export async function searchRoutines(db: Db, search: string): Promise<Routine[]> {
  const all = await listRoutines(db);
  const exact = all.filter((r) => normText(r.title) === normText(search));
  return exact.length ? exact : matchTitles(all, (r) => r.title, search, STOP);
}

/** Same title at the same time / part of the day already in the routine → don't duplicate. */
export async function findDuplicateRoutine(db: Db, title: string, time: string | null, period: RoutinePeriod | null): Promise<Routine | null> {
  const t = normText(title);
  return (await listRoutines(db)).find((r) => normText(r.title) === t && r.time === time && r.period === period) ?? null;
}

/** Narrow to the ones at this time / in this part of the day (an exact time counts in its part of the day). */
export function inSlot(list: Routine[], time?: string | null, period?: RoutinePeriod | null): Routine[] {
  if (time) {
    const exact = list.filter((r) => r.time === time);
    return exact.length ? exact : inSlot(list, null, periodOf(time));
  }
  if (period) return list.filter((r) => (r.time ? periodOf(r.time) : r.period) === period);
  return list;
}

/** Minutes after midnight when this item's slot starts (any time = 0). */
export function slotStart(r: Pick<Routine, "time" | "period">): number {
  if (r.time) return hhmmToMinutes(r.time);
  if (r.period) return hhmmToMinutes(PERIODS[r.period].start);
  return 0;
}

/* ------------------------------ formatting ------------------------------ */

const WD = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];

/** "todo dia", "seg a sex", "fim de semana", "sábado", "seg, qua e sex". */
export function daysLabel(days: number[]): string {
  const d = normDays(days);
  const key = d.join(",");
  if (key === EVERY_DAY.join(",")) return "todo dia";
  if (key === WEEKDAYS.join(",")) return "seg a sex";
  if (key === WEEKENDS.join(",")) return "fim de semana";
  if (key === "1,2,3,4,5,6") return "seg a sáb";
  if (d.length === 1) return ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"][d[0]!]!;
  // Sunday last, as people say it ("sáb e dom").
  const names = [...d.filter((x) => x !== 0), ...d.filter((x) => x === 0)].map((x) => WD[x]!);
  return `${names.slice(0, -1).join(", ")} e ${names.at(-1)}`;
}

/** "07:00", "de manhã", "à tarde", "à noite", "qualquer hora". */
export function whenLabel(r: Pick<Routine, "time" | "period">): string {
  if (r.time) return r.time;
  if (r.period === "morning") return "de manhã";
  if (r.period === "afternoon") return "à tarde";
  if (r.period === "evening") return "à noite";
  return "qualquer hora";
}

/** Short time column for day views: "07:00", "manhã", "tarde", "noite", "qualquer hora". */
function slot(r: Routine): string {
  return r.time ?? (r.period ? PERIODS[r.period].label : "qualquer hora");
}

/** "Academia — seg a sex · 07:00" */
export function routineLine(r: Routine): string {
  return `${r.title} — ${daysLabel(r.days)} · ${whenLabel(r)}`;
}

/** One day, with ✅/⬜ per item. */
export function routineDay(list: Routine[], done: Set<string>, head = "🔁 *Rotina de hoje*"): string {
  return `${head}\n${list.map((r) => `${done.has(r.id) ? "✅" : "⬜"} ${slot(r)} · ${r.title}`).join("\n")}`;
}

/** The whole routine, grouped by part of the day. */
export function formatRoutines(list: Routine[]): string {
  if (!list.length) return "🔁 Sua rotina está vazia. Exemplo: _academia de seg a sex às 7h_, _ler à noite todo dia_.";
  const groups: { head: string; items: Routine[] }[] = [];
  for (const r of list) {
    const p = r.time ? periodOf(r.time) : r.period;
    const head = p ? `${PERIODS[p].emoji} *${capitalize(PERIODS[p].label)}*` : "🕐 *Qualquer hora*";
    const g = groups.find((x) => x.head === head) ?? (groups.push({ head, items: [] }), groups.at(-1)!);
    g.items.push(r);
  }
  const body = groups.map((g) => `${g.head}\n${g.items.map((r) => `• ${r.title} — ${daysLabel(r.days)}${r.time ? ` · ${r.time}` : ""}`).join("\n")}`).join("\n\n");
  return `🔁 *Sua rotina* (${list.length})\n\n${body}\n\n_Responda “fiz a academia”, “muda a leitura pra 22h”, “tira a corrida da rotina”…_`;
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
