import { capitalize, formatAgenda, formatLine } from "./calendar/format";
import type { CalendarStore } from "./calendar/store";
import { and, eq, gte } from "drizzle-orm";

import type { Db } from "./db/client";

import { digestLog, reminderLog, type DigestKind, type Task } from "./db/schema";
import { daySummary, monthRange, monthSummary, toExpenseRef, weekSummary } from "./expenses";
import { loadState, saveState } from "./llm/state";
import { PERIODS, doneOn, routineDay, routinesOn } from "./routines";
import { inNagPhase, markNagged, nextNagAt, openTasks, taskLine, taskSection, tasksDue, toTaskRef, type NagCfg } from "./tasks";
import { addDays, hhmmToMinutes, humanDatePt, localDate, localToUtc, toLocalParts } from "./time";

type Send = (message: string) => Promise<void>;

/** What notifications need: the event store + Neon (for send claims). */
export type Ctx = { store: CalendarStore; db: Db; tz: string };

export type CronConfig = {
  morningAt: string;
  eveningAt: string;
  taskNagMinutes?: number;
  taskNagUntil?: string;
  /** Spending summaries time (default 22:30); daily one can be off, week/month always go out. */
  expenseAt?: string;
  expenseDaily?: boolean;
  /** Overall monthly limit (cents), for the warnings in the summaries. */
  expenseBudget?: number | null;
};

const EXPENSE_AT = "22:30";

const nagCfg = (cfg: CronConfig): NagCfg => ({
  morningAt: cfg.morningAt,
  every: cfg.taskNagMinutes ?? 0,
  until: cfg.taskNagUntil ?? "22:00",
});

/** Window after the target time in which a missed digest is still sent. */
const DIGEST_GRACE_MIN = 120;
/** Don't fire reminders for events that started more than this long ago. */
const REMINDER_LATE_MS = 5 * 60_000;
/** How far ahead to look for reminders (bounds the largest usable reminder_minutes). */
const REMINDER_LOOKAHEAD_MS = 8 * 86_400_000;

/** Send everything due at `now`: reminders and digests. Idempotent. */
export async function runDue(ctx: Ctx, cfg: CronConfig, send: Send, now = new Date()) {
  const results = await Promise.allSettled([
    sendReminders(ctx, send, now),
    sendDigests(ctx, cfg, send, now),
    sendTaskNags(ctx, nagCfg(cfg), send, now),
    sendRoutinePings(ctx, send, now),
  ]);
  const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => r.reason);
  if (failed.length) throw new AggregateError(failed, "notifications failed");
}

/**
 * Pending tasks: whenever one is due for a nag, ONE message lists every task
 * currently in its nag window (numbered = T1…, so "feito 2" resolves), and
 * all of them restart their interval together. Repeats until done.
 */
async function sendTaskNags(ctx: Ctx, cfg: NagCfg, send: Send, now: Date) {
  const open = await openTasks(ctx.db);
  const due = open.filter((t) => {
    const at = nextNagAt(t, cfg, ctx.tz, now);
    return at && at <= now;
  });
  if (!due.length) return;
  const list = open.filter((t) => due.includes(t) || inNagPhase(t, cfg, ctx.tz, now));
  const today = localDate(now, ctx.tz);

  const undo = await markNagged(ctx.db, list, now);
  const msg =
    list.length === 1
      ? `⏰ *Tarefa pendente:* ${taskLine(list[0]!, today)}\n_Já fez? Responda *feito* (ou *adia pra …*)_`
      : `⏰ *Tarefas pendentes* (${list.length})\n${list.map((t, i) => `${i + 1}. ${taskLine(t, today)}`).join("\n")}\n_Responda *feito 1*, *feito todas* ou *adia o 2 pra amanhã*_`;
  try {
    await send(msg);
  } catch (err) {
    await undo();
    throw err;
  }
  const state = await loadState(ctx.db, now);
  state.tasks = list.map((t) => toTaskRef(t, today));
  state.lastList = "tasks";
  await saveState(ctx.db, state, now);
}

/** A routine ping is still sent this long after its time (alarm late, retry). */
const ROUTINE_GRACE_MS = 30 * 60_000;
const ROUTINE_PERIODS = ["afternoon", "evening"] as const;
const periodKind = (p: (typeof ROUTINE_PERIODS)[number]): DigestKind => (p === "afternoon" ? "routine_afternoon" : "routine_evening");

/** Exact-time routine items due a ping on `today`: instant + key in reminder_log. Items added after their time don't count. */
async function routineTimes(ctx: Ctx, today: string) {
  const list = (await routinesOn(ctx.db, today)).filter((r) => r.time);
  return list
    .map((r) => ({ r, at: localToUtc(`${today}T${r.time}`, ctx.tz), key: `routine:${r.id}` }))
    .filter((x) => x.r.createdAt < x.at);
}

/**
 * Routine: an item with an exact time is pinged at that time (unless already
 * done today); items of the afternoon/evening without a time are pinged
 * together when that part of the day starts. Morning ones ride the morning
 * digest. Claimed in reminder_log / digest_log first, released on failure.
 */
async function sendRoutinePings(ctx: Ctx, send: Send, now: Date) {
  const today = localDate(now, ctx.tz);
  const done = await doneOn(ctx.db, today);
  const failures: unknown[] = [];

  const due = (await routineTimes(ctx, today)).filter(
    (x) => !done.has(x.r.id) && x.at <= now && now.getTime() - x.at.getTime() < ROUTINE_GRACE_MS,
  );
  const claimed: typeof due = [];
  for (const x of due) {
    const rows = await ctx.db.insert(reminderLog).values({ eventId: x.key, occurrenceStart: x.at }).onConflictDoNothing().returning();
    if (rows.length) claimed.push(x);
  }
  if (claimed.length) {
    const msg =
      claimed.length === 1
        ? `🔁 *Rotina* · ${claimed[0]!.r.time} ${claimed[0]!.r.title}\n_Quando fizer: *fiz ${claimed[0]!.r.title.toLowerCase()}*_`
        : `🔁 *Rotina*\n${claimed.map((x) => `⬜ ${x.r.time} · ${x.r.title}`).join("\n")}\n_Quando fizer: *fiz …*_`;
    try {
      await send(msg);
    } catch (err) {
      failures.push(err);
      for (const x of claimed) {
        await ctx.db.delete(reminderLog).where(and(eq(reminderLog.eventId, x.key), eq(reminderLog.occurrenceStart, x.at)));
      }
    }
  }

  for (const p of ROUTINE_PERIODS) {
    const at = localToUtc(`${today}T${PERIODS[p].start}`, ctx.tz);
    if (now < at || now.getTime() - at.getTime() >= ROUTINE_GRACE_MS) continue;
    const items = (await routinesOn(ctx.db, today)).filter((r) => !r.time && r.period === p && !done.has(r.id) && r.createdAt < at);
    if (!items.length) continue;
    const kind = periodKind(p);
    const rows = await ctx.db.insert(digestLog).values({ kind, localDate: today }).onConflictDoNothing().returning();
    if (!rows.length) continue;
    try {
      await send(routineDay(items, new Set(), `${PERIODS[p].emoji} *Rotina da ${PERIODS[p].label}*`) + "\n_Quando fizer: *fiz …*_");
    } catch (err) {
      failures.push(err);
      await ctx.db.delete(digestLog).where(and(eq(digestLog.kind, kind), eq(digestLog.localDate, today)));
    }
  }
  if (failures.length) throw new AggregateError(failures, "routine ping failed");
}

/** Next routine ping after `now` (today or tomorrow); `now` if one is due and unsent. */
async function nextRoutineWake(ctx: Ctx, now: Date): Promise<Date | null> {
  const today = localDate(now, ctx.tz);
  let next: Date | null = null;
  const consider = (at: Date) => {
    if (!next || at < next) next = at;
  };
  for (const day of [today, addDays(today, 1)]) {
    const done = day === today ? await doneOn(ctx.db, day) : new Set<string>();
    const times = (await routineTimes(ctx, day)).filter((x) => !done.has(x.r.id) && now.getTime() - x.at.getTime() < ROUTINE_GRACE_MS);
    const sent = times.length
      ? new Set(
          (await ctx.db.select({ id: reminderLog.eventId, at: reminderLog.occurrenceStart }).from(reminderLog).where(gte(reminderLog.occurrenceStart, times[0]!.at))).map(
            (r) => `${r.id}:${r.at.getTime()}`,
          ),
        )
      : new Set<string>();
    for (const x of times) if (!sent.has(`${x.key}:${x.at.getTime()}`)) consider(x.at);

    const items = await routinesOn(ctx.db, day);
    for (const p of ROUTINE_PERIODS) {
      const at = localToUtc(`${day}T${PERIODS[p].start}`, ctx.tz);
      if (now.getTime() - at.getTime() >= ROUTINE_GRACE_MS) continue;
      if (!items.some((r) => !r.time && r.period === p && !done.has(r.id) && r.createdAt < at)) continue;
      const [claimed] = await ctx.db
        .select()
        .from(digestLog)
        .where(and(eq(digestLog.kind, periodKind(p)), eq(digestLog.localDate, day)))
        .limit(1);
      if (!claimed) consider(at);
    }
  }
  if (!next) return null;
  return (next as Date) <= now ? now : next;
}

/**
 * When the scheduler should wake next: the earliest of the next digest time
 * and the next reminder due time. Returns `now` if an unsent reminder is
 * already due (e.g. event created 10 min before start with a 30 min reminder).
 */
export async function nextWakeUp(ctx: Ctx, cfg: CronConfig, now = new Date()): Promise<Date> {
  const today = localDate(now, ctx.tz);
  let next = [today, addDays(today, 1)]
    .flatMap((d) => [cfg.morningAt, cfg.eveningAt, cfg.expenseAt ?? EXPENSE_AT].map((t) => localToUtc(`${d}T${t}`, ctx.tz)))
    .filter((d) => d > now)
    .reduce((a, b) => (a < b ? a : b));

  const since = new Date(now.getTime() - REMINDER_LATE_MS);
  const [occ, sent] = await Promise.all([
    ctx.store.findOccurrences(since, new Date(now.getTime() + REMINDER_LOOKAHEAD_MS)),
    ctx.db
      .select({ eventId: reminderLog.eventId, occurrenceStart: reminderLog.occurrenceStart })
      .from(reminderLog)
      .where(gte(reminderLog.occurrenceStart, since)),
  ]);
  const sentKeys = new Set(sent.map((r) => `${r.eventId}:${r.occurrenceStart.getTime()}`));

  const routineAt = await nextRoutineWake(ctx, now);
  if (routineAt) {
    if (routineAt <= now) return now;
    if (routineAt < next) next = routineAt;
  }

  for (const t of await openTasks(ctx.db)) {
    const at = nextNagAt(t, nagCfg(cfg), ctx.tz, now);
    if (!at) continue;
    if (at <= now) return now;
    if (at < next) next = at;
  }

  for (const o of occ) {
    const mins = o.event.reminderMinutes;
    if (o.event.allDay || mins == null || o.start < since) continue;
    if (sentKeys.has(`${o.event.id}:${o.start.getTime()}`)) continue;
    const due = new Date(o.start.getTime() - mins * 60_000);
    if (due <= now) return now;
    if (due < next) next = due;
  }
  return next;
}

async function sendReminders(ctx: Ctx, send: Send, now: Date) {
  const occ = await ctx.store.findOccurrences(new Date(now.getTime() - REMINDER_LATE_MS),
    new Date(now.getTime() + REMINDER_LOOKAHEAD_MS),
  );
  const failures: unknown[] = [];
  for (const o of occ) {
    const mins = o.event.reminderMinutes;
    if (o.event.allDay || mins == null) continue;
    if (o.start.getTime() < now.getTime() - REMINDER_LATE_MS) continue; // only check starts
    if (o.start.getTime() - mins * 60_000 > now.getTime()) continue; // not due yet

    // Claim first so overlapping runs never double-send; release on failure
    // so the alarm retry sends it again.
    const claimed = await ctx.db
      .insert(reminderLog)
      .values({ eventId: o.event.id, occurrenceStart: o.start })
      .onConflictDoNothing()
      .returning();
    if (!claimed.length) continue;

    const left = Math.round((o.start.getTime() - now.getTime()) / 60_000);
    const when = left <= 0 ? "Começando agora" : `Daqui a ${humanMinutes(left)}`;
    try {
      await send(`⏰ ${when}:\n${formatLine(o, localDate(o.start, ctx.tz), ctx.tz)}`);
    } catch (err) {
      failures.push(err);
      await ctx.db
        .delete(reminderLog)
        .where(and(eq(reminderLog.eventId, o.event.id), eq(reminderLog.occurrenceStart, o.start)));
    }
  }
  if (failures.length) throw new AggregateError(failures, "reminder send failed");
}

async function sendDigests(ctx: Ctx, cfg: CronConfig, send: Send, now: Date) {
  const p = toLocalParts(now, ctx.tz);
  const nowMin = p.hour * 60 + p.minute;
  const today = localDate(now, ctx.tz);

  const due = (at: string) => {
    const t = hhmmToMinutes(at);
    return nowMin >= t && nowMin < t + DIGEST_GRACE_MIN;
  };
  const claim = async (kind: DigestKind) =>
    (
      await ctx.db
        .insert(digestLog)
        .values({ kind, localDate: today })
        .onConflictDoNothing()
        .returning()
    ).length > 0;

  const release = (kind: DigestKind) =>
    ctx.db.delete(digestLog).where(and(eq(digestLog.kind, kind), eq(digestLog.localDate, today)));
  /** build() returning null = nothing to say (claimed anyway: no re-check every alarm). */
  const deliver = async (kind: DigestKind, build: () => Promise<string | null>) => {
    if (!(await claim(kind))) return;
    try {
      const msg = await build();
      if (msg) await send(msg);
    } catch (err) {
      await release(kind);
      throw err;
    }
  };

  if (due(cfg.morningAt)) await deliver("morning", () => morningDigest(ctx, today));
  if (due(cfg.eveningAt)) await deliver("evening", () => eveningDigest(ctx, addDays(today, 1)));

  // Spending: the day (unless turned off), Sunday the week, the last day the month.
  if (due(cfg.expenseAt ?? EXPENSE_AT)) {
    const budget = cfg.expenseBudget ?? null;
    if (cfg.expenseDaily !== false) {
      await deliver("expense_day", async () => {
        const r = await daySummary(ctx.db, today, budget);
        if (!r) return null;
        // Numbered = G1…, so "muda o 2 pra 30" right after resolves.
        const state = await loadState(ctx.db, now);
        state.expenses = r.listed.slice(0, 10).map((e) => toExpenseRef(e, today));
        state.lastList = "expenses";
        await saveState(ctx.db, state, now);
        return r.text;
      });
    }
    if (p.weekday === 0) await deliver("expense_week", () => weekSummary(ctx.db, today));
    if (monthRange(today)[1] === today) await deliver("expense_month", () => monthSummary(ctx.db, today, budget));
  }
}

/** Digest task numbers = T1…, so "feito 2" right after resolves. */
async function rememberTasks(ctx: Ctx, tasks: Task[], today: string) {
  if (!tasks.length) return;
  const now = new Date();
  const state = await loadState(ctx.db, now);
  state.tasks = tasks.slice(0, 10).map((t) => toTaskRef(t, today));
  state.lastList = "tasks";
  await saveState(ctx.db, state, now);
}

export async function morningDigest(ctx: Ctx, today: string): Promise<string> {
  const occ = await ctx.store.findOccurrences(localToUtc(today, ctx.tz), localToUtc(addDays(today, 1), ctx.tz));
  const head = `☀️ *Bom dia!* Hoje é ${humanDatePt(today)}.`;
  const body = occ.length
    ? `Sua agenda:\n\n${formatAgenda(occ, today, today, ctx.tz)}`
    : "Agenda livre hoje ✨";

  // Peek at the next 3 days so nothing sneaks up.
  const next = await ctx.store.findOccurrences(localToUtc(addDays(today, 1), ctx.tz),
    localToUtc(addDays(today, 4), ctx.tz),
  );
  const peek = next.length
    ? `\n\n👀 *Próximos dias*\n${next
        .slice(0, 6)
        .map((o) => {
          const d = localDate(o.start, ctx.tz) < addDays(today, 1) ? addDays(today, 1) : localDate(o.start, ctx.tz);
          return `${capitalize(humanDatePt(d).split(",")[0]!)}: ${formatLine(o, d, ctx.tz)}`;
        })
        .join("\n")}`
    : "";
  const tasks = await tasksDue(ctx.db, today, today, true);
  await rememberTasks(ctx, tasks, today);
  const todo = tasks.length ? `\n\n${taskSection(tasks, today, "📝 *Tarefas pra hoje*")}` : "";
  const daily = await routinesOn(ctx.db, today);
  const routine = daily.length ? `\n\n${routineDay(daily, await doneOn(ctx.db, today))}` : "";
  return `${head}\n${body}${todo}${routine}${peek}`;
}

export async function eveningDigest(ctx: Ctx, tomorrow: string): Promise<string> {
  const occ = await ctx.store.findOccurrences(localToUtc(tomorrow, ctx.tz),
    localToUtc(addDays(tomorrow, 1), ctx.tz),
  );
  const today = addDays(tomorrow, -1);
  const tasks = await tasksDue(ctx.db, tomorrow, tomorrow);
  await rememberTasks(ctx, tasks, today);
  const todo = tasks.length ? `\n\n${taskSection(tasks, today, "📝 *Tarefas pra amanhã*")}` : "";
  if (!occ.length) return `🌙 Amanhã (${humanDatePt(tomorrow)}) tá livre de compromissos.${todo}\n\nBoa noite! ✨`;
  return `🌙 *Prévia de amanhã*\n\n${formatAgenda(occ, tomorrow, tomorrow, ctx.tz)}${todo}`;
}

function humanMinutes(m: number): string {
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r ? `${h}h${String(r).padStart(2, "0")}` : `${h}h`;
}
