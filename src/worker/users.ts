import { and, asc, desc, eq, isNotNull, ne, or } from "drizzle-orm";

import { GUEST_CATEGORIES } from "./calendar/sqlite-store";
import { settings, type Settings } from "./config";
import type { Db } from "./db/client";
import { categories, inboundMessages, profile, users, type Profile, type User } from "./db/schema";
import { canonPhone, digits } from "./zapi";

/*
 * Multi-user: every person has their own Durable Object (own SQLite, alarm,
 * inbox, state). The owner keeps "main" with events in iCloud; everyone the
 * owner adds (pnpm db add-user; no public signup) gets events in their
 * object's SQLite, shown on their phone through a read-only ICS feed. The
 * "registry" object only keeps the users table (who may talk to the bot, and feed tokens).
 */

/* ------------------------------- registry ------------------------------- */

export async function findUser(db: Db, phone: string): Promise<User | null> {
  const [row] = await db.select().from(users).where(eq(users.phone, canonPhone(phone))).limit(1);
  return row ?? null;
}

export async function findUserByToken(db: Db, token: string): Promise<User | null> {
  if (!/^[a-f0-9]{32,}$/.test(token)) return null;
  const [row] = await db.select().from(users).where(eq(users.icsToken, token)).limit(1);
  return row ?? null;
}

export async function listUsers(db: Db): Promise<User[]> {
  return db.select().from(users).orderBy(asc(users.createdAt));
}

/** Add a user (no-op when already registered). Returns the stored row. */
export async function addUser(db: Db, phone: string, name: string | null): Promise<User> {
  const key = canonPhone(phone);
  const token = [...crypto.getRandomValues(new Uint8Array(20))].map((b) => b.toString(16).padStart(2, "0")).join("");
  await db.insert(users).values({ phone: key, name, icsToken: token }).onConflictDoNothing();
  return (await findUser(db, key))!;
}

export async function removeUser(db: Db, phone: string): Promise<boolean> {
  const res = await db.delete(users).where(eq(users.phone, canonPhone(phone))).returning({ phone: users.phone });
  return res.length > 0;
}

/* -------------------------------- profile ------------------------------- */

export async function loadProfile(db: Db): Promise<Profile | null> {
  const [row] = await db.select().from(profile).where(eq(profile.id, 1)).limit(1);
  return row ?? null;
}

export type ProfilePatch = Partial<Pick<Profile, "tz" | "morningAt" | "eveningAt" | "defaultReminder" | "taskNagMinutes" | "name" | "expenseDaily" | "expenseAt" | "expenseBudget">>;

/** Change settings. The owner's object gets a row on its first change. */
export async function updateProfile(db: Db, patch: ProfilePatch): Promise<Profile> {
  await db.insert(profile).values({ id: 1, ...patch }).onConflictDoUpdate({ target: profile.id, set: patch });
  return (await loadProfile(db))!;
}

/** First message of a new user: profile + starter categories. Idempotent. */
export async function setupGuest(db: Db, phone: string, name: string | null, feedUrl: string, tz?: string | null): Promise<void> {
  await db
    .insert(profile)
    .values({ id: 1, phone: digits(phone), name, storage: "local", feedUrl, tz: tz ?? null })
    .onConflictDoUpdate({ target: profile.id, set: { feedUrl } });
  if ((await db.select().from(categories).limit(1)).length) return;
  await db.insert(categories).values(
    GUEST_CATEGORIES.map((c, i) => ({ ...c, color: ["#1BADF8", "#FF9500", "#CC73E1"][i]! })),
  );
}

/** Deployment settings (env) overridden by this user's choices. */
export function userSettings(env: Parameters<typeof settings>[0], p: Profile | null): Settings {
  const base = settings(env);
  if (!p) return base;
  return {
    ...base,
    tz: p.tz ?? base.tz,
    morningAt: p.morningAt ?? base.morningAt,
    eveningAt: p.eveningAt ?? base.eveningAt,
    defaultReminder: p.defaultReminder ?? base.defaultReminder,
    taskNagMinutes: p.taskNagMinutes ?? base.taskNagMinutes,
    expenseAt: p.expenseAt ?? base.expenseAt,
    expenseDaily: p.expenseDaily ?? base.expenseDaily,
  };
}

export const isGuest = (p: Profile | null) => p?.storage === "local";

/* ------------------------------ inactivity ------------------------------ */

/** Users (not the owner) who haven't written for this long get no proactive messages. */
export const QUIET_AFTER_DAYS = 7;

/** When this user last really wrote (empty webhook rows don't count). */
export async function lastHeardFrom(db: Db): Promise<Date | null> {
  const [row] = await db
    .select({ at: inboundMessages.receivedAt })
    .from(inboundMessages)
    .where(or(ne(inboundMessages.text, ""), isNotNull(inboundMessages.mediaUrl)))
    .orderBy(desc(inboundMessages.receivedAt))
    .limit(1);
  return row?.at ?? null;
}

/**
 * No digests, reminders, nags or summaries for a user who hasn't written in
 * QUIET_AFTER_DAYS: one-way messages get the bot's number reported as spam.
 * The owner always gets them. Their next message turns everything back on.
 */
export async function isQuiet(db: Db, p: Profile | null, now = new Date()): Promise<boolean> {
  if (!p?.phone) return false;
  const last = await lastHeardFrom(db);
  return !last || now.getTime() - last.getTime() > QUIET_AFTER_DAYS * 86_400_000;
}
