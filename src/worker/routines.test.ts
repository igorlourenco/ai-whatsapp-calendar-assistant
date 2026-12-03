import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { memoryStore } from "./calendar/memory-store";
import { executeActions, guardDeletes, type AppCtx } from "./llm/execute";
import type { Action } from "./llm/extract";
import { buildPrompt } from "./llm/extract";
import { morningDigest, nextWakeUp, runDue } from "./notifications";
import { daysLabel, listRoutines } from "./routines";
import { memoryDb } from "./testing/sqlite";
import { localDateTime, localToUtc } from "./time";

const TZ = "America/Araguaina";
const cfg = { morningAt: "07:00", eveningAt: "21:00" };
let ctx: AppCtx;

const run = async (actions: Action[], id?: string) => (await executeActions({ ...ctx, sourceMessageId: id }, actions)).reply;
const add = (a: Partial<Extract<Action, { type: "create_routine" }>>): Action => ({ type: "create_routine", title: "X", days: "daily", ...a });
const at = (local: string) => localToUtc(local, TZ);

beforeAll(async () => {
  // Sunday 2026-11-15, 09:00 local: everything below is created before Monday.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at("2026-11-15T09:00"));
  ctx = {
    store: memoryStore(TZ, 30, [{ slug: "pessoal", name: "Pessoal", emoji: "🏠", isDefault: true }]),
    db: await memoryDb(),
    tz: TZ,
    defaultReminder: 30,
  };
});
afterAll(() => vi.useRealTimers());

describe("days label", () => {
  it("names the usual sets", () => {
    expect(daysLabel([0, 1, 2, 3, 4, 5, 6])).toBe("todo dia");
    expect(daysLabel([5, 1, 2, 3, 4])).toBe("seg a sex");
    expect(daysLabel([6, 0])).toBe("fim de semana");
    expect(daysLabel([6])).toBe("sábado");
    expect(daysLabel([0, 1, 3, 5])).toBe("seg, qua, sex e dom");
  });
});

describe("routine", () => {
  it("adds items with exact time or part of the day; reply re-read from the DB", async () => {
    expect(await run([add({ title: "Academia", days: "weekdays", time: "07:00" })], "r1")).toBe(
      "🔁 *Na rotina*\n*Academia*\n🗓️ seg a sex · 07:00\n⏰ te aviso às 07:00 (se ainda não tiver feito)\n_Quando fizer: “fiz academia”_",
    );
    await run([add({ title: "Meditar", period: "morning" })], "r2");
    await run([add({ title: "Ler", period: "evening" })], "r3");
    await run([add({ title: "Faxina", days: [6], period: "afternoon" })], "r4");
    await run([add({ title: "Beber água" })], "r5");
    expect((await listRoutines(ctx.db)).map((r) => r.title)).toEqual(["Meditar", "Academia", "Faxina", "Ler", "Beber água"]);
  });

  it("never duplicates (retry or same title again)", async () => {
    await run([add({ title: "Academia", days: "weekdays", time: "07:00" })], "r1");
    expect(await run([add({ title: "academia", time: "07:00" })], "r6")).toMatch(/^ℹ️ \*Já está na rotina:\* Academia — seg a sex · 07:00/);
    expect(await listRoutines(ctx.db)).toHaveLength(5);
  });

  it("lists the whole routine by part of the day", async () => {
    expect(await run([{ type: "list_routine" }])).toBe(
      "🔁 *Sua rotina* (5)\n\n🌅 *Manhã*\n• Meditar — todo dia\n• Academia — seg a sex · 07:00\n\n🌤️ *Tarde*\n• Faxina — sábado\n\n🌙 *Noite*\n• Ler — todo dia\n\n🕐 *Qualquer hora*\n• Beber água — todo dia\n\n_Responda “fiz a academia”, “muda a leitura pra 22h”, “tira a corrida da rotina”…_",
    );
  });

  it("a day's view only has that weekday's items", async () => {
    expect(await run([{ type: "list_routine", date: "2026-11-21" }])).toBe(
      "🔁 *Rotina de 21/11*\n⬜ manhã · Meditar\n⬜ tarde · Faxina\n⬜ noite · Ler\n⬜ qualquer hora · Beber água",
    );
  });

  it("the prompt lists the routine so 'fiz X' can be matched", () => {
    expect(buildPrompt(new Date(), TZ, [], undefined, [], ["Academia — seg a sex · 07:00"])).toContain("Rotina do usuário:\n- Academia — seg a sex · 07:00");
  });

  it("changes: an exact time replaces the period and vice versa", async () => {
    expect(await run([{ type: "update_routine", search: "ler", changes: { time: "22:00" } }])).toContain("🗓️ todo dia · 22:00");
    expect(await run([{ type: "update_routine", search: "ler", changes: { period: "evening" } }])).toContain("🗓️ todo dia · à noite");
    expect(await run([{ type: "update_routine", search: "corrida", changes: { time: "06:00" } }])).toBe(
      "❓ Não achei “corrida” na sua rotina. Manda _minha rotina_ pra ver.",
    );
  });

  it("delete needs an explicit word", async () => {
    await run([add({ title: "Corrida", days: [2, 4], time: "06:00" })], "r7");
    expect(guardDeletes("corrida", [{ type: "delete_routine", search: "corrida" }]).actions).toHaveLength(0);
    expect(guardDeletes("tira a corrida da rotina", [{ type: "delete_routine", search: "corrida" }]).actions).toHaveLength(1);
    expect(await run([{ type: "delete_routine", search: "corrida" }])).toBe("🗑️ *Tirado da rotina:* Corrida");
    expect(await listRoutines(ctx.db)).toHaveLength(5);
  });
});

describe("routine during the day", () => {
  const sent: string[] = [];
  const send = async (m: string) => void sent.push(m);
  const tick = (local: string) => runDue(ctx, cfg, send, at(local));

  it("morning digest shows today's routine", async () => {
    vi.setSystemTime(at("2026-11-16T07:00"));
    expect(await morningDigest(ctx, "2026-11-16")).toContain(
      "🔁 *Rotina de hoje*\n⬜ manhã · Meditar\n⬜ 07:00 · Academia\n⬜ noite · Ler\n⬜ qualquer hora · Beber água",
    );
  });

  it("wakes up for the exact-time item and pings it once", async () => {
    expect(localDateTime(await nextWakeUp(ctx, cfg, at("2026-11-16T06:30")), TZ)).toBe("2026-11-16T07:00");
    await tick("2026-11-16T07:00");
    await tick("2026-11-16T07:05");
    expect(sent.filter((m) => m.startsWith("🔁"))).toEqual(["🔁 *Rotina* · 07:00 Academia\n_Quando fizer: *fiz academia*_"]);
  });

  it("'fiz' marks today and says what's left; the morning item is done too", async () => {
    vi.setSystemTime(at("2026-11-16T08:00"));
    expect(await run([{ type: "done_routine", search: "academia" }])).toBe(
      "✅ *Feito hoje:* Academia\n🔁 Falta hoje: Meditar (de manhã), Ler (à noite), Beber água (qualquer hora)",
    );
    await run([{ type: "done_routine", search: "meditar" }]);
    expect(await run([{ type: "list_routine", date: "2026-11-16" }])).toBe(
      "🔁 *Rotina de hoje*\n✅ manhã · Meditar\n✅ 07:00 · Academia\n⬜ noite · Ler\n⬜ qualquer hora · Beber água",
    );
    expect(await run([{ type: "done_routine", search: "meditar", undo: true }])).toBe("↩️ *Desmarcado:* Meditar (hoje)");
  });

  it("evening items are pinged together at 18:00, not if already done", async () => {
    expect(localDateTime(await nextWakeUp(ctx, cfg, at("2026-11-16T12:00")), TZ)).toBe("2026-11-16T18:00");
    sent.length = 0;
    await tick("2026-11-16T18:00");
    await tick("2026-11-16T18:10");
    expect(sent).toEqual(["🌙 *Rotina da noite*\n⬜ noite · Ler\n_Quando fizer: *fiz …*_"]);
  });

  it("an item done before its time isn't pinged", async () => {
    vi.setSystemTime(at("2026-11-17T06:00"));
    await run([{ type: "done_routine", search: "academia" }]);
    sent.length = 0;
    await tick("2026-11-17T07:00");
    expect(sent.filter((m) => m.startsWith("🔁 *Rotina*"))).toHaveLength(0);
  });

  it("failed send is released, so the retry sends", async () => {
    sent.length = 0;
    await expect(runDue(ctx, cfg, async () => { throw new Error("zapi down"); }, at("2026-11-18T07:00"))).rejects.toThrow();
    await tick("2026-11-18T07:01");
    expect(sent).toContain("🔁 *Rotina* · 07:00 Academia\n_Quando fizer: *fiz academia*_");
  });

  it("an item added after its time today waits for the next day", async () => {
    vi.setSystemTime(at("2026-11-18T10:00"));
    await run([add({ title: "Alongar", time: "09:50" })], "r8");
    sent.length = 0;
    await tick("2026-11-18T10:00");
    expect(sent).toHaveLength(0);
  });

  it("a single-day query includes the routine", async () => {
    vi.setSystemTime(at("2026-11-21T09:00"));
    expect(await run([{ type: "query", from: "2026-11-21", to: "2026-11-21" }])).toContain("🔁 *Rotina de hoje*\n⬜ manhã · Meditar\n⬜ 09:50 · Alongar\n⬜ tarde · Faxina");
  });
});

describe("same name at several times of the day", () => {
  let c: AppCtx;
  const go = async (actions: Action[], id?: string) => (await executeActions({ ...c, sourceMessageId: id }, actions)).reply;

  beforeAll(async () => {
    vi.setSystemTime(at("2026-11-23T05:00"));
    c = { ...ctx, db: await memoryDb() };
    // One message, three "Ler": distinct ids, no duplicate block.
    await go([add({ title: "Ler", period: "morning" }), add({ title: "Ler", period: "afternoon" }), add({ title: "Ler", period: "evening" }), add({ title: "Almoçar", time: "12:00" })], "s1");
  });

  it("keeps all three; the same one again is a duplicate", async () => {
    expect((await listRoutines(c.db)).map((r) => `${r.title} ${r.time ?? r.period}`)).toEqual(["Ler morning", "Ler afternoon", "Almoçar 12:00", "Ler evening"]);
    expect(await go([add({ title: "ler", period: "evening" })], "s2")).toMatch(/^ℹ️ \*Já está na rotina:\* Ler — todo dia · à noite/);
  });

  it("'fiz ler' marks the one whose part of the day has started", async () => {
    vi.setSystemTime(at("2026-11-23T14:00"));
    expect(await go([{ type: "done_routine", search: "ler" }])).toBe(
      "✅ *Feito hoje:* Ler\n🔁 Falta hoje: Ler (de manhã), Almoçar (12:00), Ler (à noite)",
    );
    // Afternoon one done → the morning one (still pending) is next.
    await go([{ type: "done_routine", search: "ler" }]);
    expect(await go([{ type: "list_routine", date: "2026-11-23" }])).toBe(
      "🔁 *Rotina de hoje*\n✅ manhã · Ler\n✅ tarde · Ler\n⬜ 12:00 · Almoçar\n⬜ noite · Ler",
    );
  });

  it("at_period picks one; with no hint, change/delete ask which", async () => {
    expect(await go([{ type: "update_routine", search: "ler", at_period: "evening", changes: { time: "22:00" } }])).toContain("🗓️ todo dia · 22:00");
    expect(await go([{ type: "delete_routine", search: "ler" }])).toBe(
      "❓ “ler” está na rotina 3 vezes: Ler (de manhã), Ler (à tarde), Ler (22:00). Qual? (ex: _ler da noite_, _a das 7h_)",
    );
    expect(await go([{ type: "delete_routine", search: "ler", at_period: "morning" }])).toBe("🗑️ *Tirado da rotina:* Ler");
    expect(await listRoutines(c.db)).toHaveLength(3);
  });
});
