import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

/*
 * Lives in the Scheduler Durable Object's embedded SQLite (one instance,
 * single user). Events themselves live in iCloud; this is control state only.
 * Timestamps are epoch-ms integers; JSON columns are text.
 */

const now = () => new Date();
const ts = (name: string) => integer(name, { mode: "timestamp_ms" });

export type Recurrence = {
  freq: "daily" | "weekly" | "monthly" | "yearly";
  /** Every N units (default 1). */
  interval?: number;
  /** Weekly only: 0=Sun … 6=Sat. Defaults to the start's weekday. */
  byWeekday?: number[];
  /** Last local date (YYYY-MM-DD, inclusive) an occurrence may start on. */
  until?: string;
  /** Max number of occurrences. */
  count?: number;
};

/** Category ↔ iCloud calendar, plus the emoji shown on WhatsApp. */
export const categories = sqliteTable("categories", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  /** Lowercase, accent-free key the model refers to (e.g. "work"). */
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  emoji: text("emoji").notNull(),
  /** Hex color (mirrors the iCloud calendar color). */
  color: text("color").notNull().default("#64748b"),
  /** iCloud calendar collection URL. */
  calendarUrl: text("calendar_url").unique(),
  /** What belongs here, in the user's words; shown to the model to pick a category. */
  description: text("description"),
  /** Where events go when the message doesn't fit any category. */
  isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
  createdAt: ts("created_at").notNull().$defaultFn(now),
});

/** One row per reminder sent (claimed before sending, released on failure). */
export const reminderLog = sqliteTable(
  "reminder_log",
  {
    /** Store event id (iCloud object URL). */
    eventId: text("event_id").notNull(),
    occurrenceStart: ts("occurrence_start").notNull(),
    sentAt: ts("sent_at").notNull().$defaultFn(now),
  },
  (t) => [primaryKey({ columns: [t.eventId, t.occurrenceStart] })],
);

export type DigestKind = "morning" | "evening" | "expense_day" | "expense_week" | "expense_month" | "routine_afternoon" | "routine_evening";

export const digestLog = sqliteTable(
  "digest_log",
  {
    /** expense_*: the 22:30 spending summaries (day / Sunday week / last-day month); routine_*: the afternoon/evening routine ping. */
    kind: text("kind").$type<DigestKind>().notNull(),
    /** YYYY-MM-DD in the configured timezone. */
    localDate: text("local_date").notNull(),
    sentAt: ts("sent_at").notNull().$defaultFn(now),
  },
  (t) => [primaryKey({ columns: [t.kind, t.localDate] })],
);

/**
 * Durable inbox. The webhook hands each message to the Durable Object, which
 * stores it here (deduped on Z-API messageId) and processes rows in order:
 *   pending → (model ran, reply stored) answered → (WhatsApp sent) done
 *   any step failing MAX_ATTEMPTS times → failed (user is told explicitly)
 * Storing the reply before sending means a send retry never re-runs the model.
 */
export const inboundMessages = sqliteTable(
  "inbound_messages",
  {
    messageId: text("message_id").primaryKey(),
    phone: text("phone").notNull().default(""),
    text: text("text").notNull().default(""),
    /** Attached image (Z-API temporary URL) and its MIME type, if any. */
    mediaUrl: text("media_url"),
    mediaMime: text("media_mime"),
    status: text("status").$type<"pending" | "answered" | "done" | "failed">().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    reply: text("reply"),
    lastError: text("last_error"),
    nextAttemptAt: ts("next_attempt_at").notNull().$defaultFn(now),
    receivedAt: ts("received_at").notNull().$defaultFn(now),
    processedAt: ts("processed_at"),
  },
  (t) => [index("inbound_status_idx").on(t.status, t.receivedAt)],
);

/**
 * Events created while handling a WhatsApp message. Lets the failure notice
 * say exactly what got saved before something broke.
 */
export const messageEvents = sqliteTable(
  "message_events",
  {
    messageId: text("message_id").notNull(),
    eventId: text("event_id").notNull(),
    label: text("label").notNull(),
    createdAt: ts("created_at").notNull().$defaultFn(now),
  },
  (t) => [primaryKey({ columns: [t.messageId, t.eventId] })],
);

/**
 * Structured conversation state (single row, id=1). NOT a chat transcript:
 * the model never sees past replies, only these code-built facts.
 * - draft: an incomplete create waiting for missing fields (e.g. the date)
 * - pick: a "qual deles?" question waiting for the user's choice
 * - focus: events recently created/changed/listed, exposed to the model as
 *   E1, E2… so "muda pra 16h" / "apaga esse" / "o segundo" resolve.
 */
export type DraftCreate = {
  /** "task": a create_task waiting for its due date. Default: an event. */
  kind?: "task";
  title: string;
  date?: string | null;
  start_time?: string | null;
  end_time?: string | null;
  last_date?: string | null;
  category?: string | null;
  location?: string | null;
  notes?: string | null;
  recurrence?: Recurrence | null;
  reminder_minutes?: number | null;
};
export type FocusItem = { eventId: string; occurrenceStart: string; label: string };
/** An expense recently logged/changed/listed, exposed to the model as G1, G2… */
export type ExpenseRef = { expenseId: string; label: string };
/** A task recently created/changed/listed, exposed to the model as T1, T2… */
export type TaskRef = { taskId: string; label: string };
export type PendingPick =
  | { action: "delete"; only_that_day?: boolean | null }
  | { action: "update"; changes: Record<string, unknown> }
  | { action: "complete_task" }
  | { action: "delete_task" }
  | { action: "update_task"; changes: Record<string, unknown> }
  | { action: "delete_expense" }
  | { action: "update_expense"; changes: Record<string, unknown> };

/**
 * Events read from an image, shown to the user as a numbered preview and NOT
 * saved until they answer "sim" / "não" / "1,3". items are validated create
 * actions (see llm/extract.ts).
 */
export type PendingBatch = { messageId: string; createdAt: string; items: Record<string, unknown>[] };

export const assistantState = sqliteTable("assistant_state", {
  id: integer("id").primaryKey().default(1),
  draft: text("draft", { mode: "json" }).$type<DraftCreate | null>(),
  pick: text("pick", { mode: "json" }).$type<PendingPick | null>(),
  draftAt: ts("draft_at"),
  focus: text("focus", { mode: "json" }).$type<FocusItem[]>().notNull().default([]),
  focusAt: ts("focus_at"),
  batch: text("batch", { mode: "json" }).$type<PendingBatch | null>(),
  batchAt: ts("batch_at"),
  taskFocus: text("task_focus", { mode: "json" }).$type<TaskRef[]>().notNull().default([]),
  taskFocusAt: ts("task_focus_at"),
  expenseFocus: text("expense_focus", { mode: "json" }).$type<ExpenseRef[]>().notNull().default([]),
  expenseFocusAt: ts("expense_focus_at"),
  /** Which numbered list the user saw last (or touched last, for expenses), so a bare "o 2" means E2, T2 or G2. */
  lastList: text("last_list").$type<"events" | "tasks" | "expenses">(),
});

/**
 * To-dos ("pagar boleto sexta", "me lembra de ligar pro banco 10h"). Unlike
 * events they live here, not in iCloud: Apple doesn't expose the current
 * Reminders app over CalDAV. A task has an optional due date/time, can
 * repeat, and stays open until marked done.
 */
export const tasks = sqliteTable(
  "tasks",
  {
    /** `<messageId>:<normalized title>` when created from a message (idempotent retries). */
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    /** YYYY-MM-DD in the configured timezone; null = no date. */
    dueDate: text("due_date"),
    /** HH:mm local; when set, a WhatsApp nag is sent at that time. */
    dueTime: text("due_time"),
    /** Repeating task: marking it done moves it to the next due date. */
    recurrence: text("recurrence", { mode: "json" }).$type<Recurrence | null>(),
    notes: text("notes"),
    /** Category slug (same categories as events); null/unknown = the default one. */
    category: text("category"),
    status: text("status").$type<"open" | "done">().notNull().default("open"),
    /** Nag sent for the current due time (cleared whenever the due changes). */
    remindedAt: ts("reminded_at"),
    createdAt: ts("created_at").notNull().$defaultFn(now),
    doneAt: ts("done_at"),
  },
  (t) => [index("tasks_status_due_idx").on(t.status, t.dueDate)],
);

export type Task = typeof tasks.$inferSelect;

/** Part of the day for a routine item without an exact time. */
export type RoutinePeriod = "morning" | "afternoon" | "evening";

/**
 * Daily routine ("academia seg a sex 7h", "ler à noite todo dia"): fixed
 * parts of the day, not to-dos. Each repeats on its weekdays, at an exact
 * time or in a part of the day, forever (until deleted). Being done is per
 * day (routine_log), so nothing carries over: a missed day is just missed.
 */
export const routines = sqliteTable("routines", {
  /** `<messageId>:<normalized title>` when created from a message (idempotent retries). */
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  /** Weekdays it happens on, 0=Sun … 6=Sat (sorted, never empty). */
  days: text("days", { mode: "json" }).$type<number[]>().notNull(),
  /** HH:mm local: pinged at this time. */
  time: text("time"),
  /** When there's no exact time: manhã/tarde/noite; null with no time = any time of day. */
  period: text("period").$type<RoutinePeriod>(),
  createdAt: ts("created_at").notNull().$defaultFn(now),
});

export type Routine = typeof routines.$inferSelect;

/** A routine done on a given (local) day. */
export const routineLog = sqliteTable(
  "routine_log",
  {
    routineId: text("routine_id").notNull(),
    /** YYYY-MM-DD in the configured timezone. */
    localDate: text("local_date").notNull(),
    doneAt: ts("done_at").notNull().$defaultFn(now),
  },
  (t) => [primaryKey({ columns: [t.routineId, t.localDate] })],
);

export type Category = typeof categories.$inferSelect;

/**
 * Shopping list ("compra leite e ovos", "comprei o leite"). One list, no
 * dates, no nags: a dated purchase is a task instead. Bought items are kept
 * (status "bought") so the history survives; the list shows open ones only.
 */
export const shoppingItems = sqliteTable(
  "shopping_items",
  {
    /** `<messageId>:<normalized name>` when created from a message (idempotent retries). */
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    status: text("status").$type<"open" | "bought">().notNull().default("open"),
    createdAt: ts("created_at").notNull().$defaultFn(now),
    boughtAt: ts("bought_at"),
  },
  (t) => [index("shopping_status_idx").on(t.status, t.createdAt)],
);

export type ShoppingItem = typeof shoppingItems.$inferSelect;

/**
 * Spending categories. Separate from the calendar ones: seeded by the
 * migration with a fixed starter set, the user can add more. budget = monthly
 * limit in cents (null = none), warned about at 80% and 100%.
 */
export const expenseCategories = sqliteTable("expense_categories", {
  slug: text("slug").primaryKey(),
  name: text("name").notNull(),
  emoji: text("emoji").notNull(),
  /** What belongs here; shown to the model to pick one. */
  description: text("description"),
  isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
  budget: integer("budget"),
  createdAt: ts("created_at").notNull().$defaultFn(now),
});

export type ExpenseCategory = typeof expenseCategories.$inferSelect;

/** What the user spent ("gastei 45 no ifood"). Amounts in BRL cents. */
export const expenses = sqliteTable(
  "expenses",
  {
    /** `<messageId>:<normalized description>:<cents>` when from a message (idempotent retries). */
    id: text("id").primaryKey(),
    amount: integer("amount").notNull(),
    description: text("description").notNull(),
    /** expense_categories.slug; unknown = the default one. */
    category: text("category").notNull(),
    /** YYYY-MM-DD (local) the money was spent. */
    spentOn: text("spent_on").notNull(),
    createdAt: ts("created_at").notNull().$defaultFn(now),
  },
  (t) => [index("expenses_spent_idx").on(t.spentOn)],
);

export type Expense = typeof expenses.$inferSelect;

/**
 * Events of users without iCloud (everyone but the owner). Same shape the
 * CalendarStore exposes; served to their phones as a read-only ICS feed.
 */
export const events = sqliteTable(
  "events",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    allDay: integer("all_day", { mode: "boolean" }).notNull(),
    startAt: ts("start_at").notNull(),
    /** Exclusive. */
    endAt: ts("end_at").notNull(),
    categoryId: text("category_id"),
    location: text("location"),
    notes: text("notes"),
    recurrence: text("recurrence", { mode: "json" }).$type<Recurrence | null>(),
    /** Cancelled occurrences of a recurring event (ISO instants). */
    exdates: text("exdates", { mode: "json" }).$type<string[]>().notNull().default([]),
    reminderMinutes: integer("reminder_minutes"),
    sourceMessageId: text("source_message_id"),
    createdAt: ts("created_at").notNull().$defaultFn(now),
    updatedAt: ts("updated_at").notNull().$defaultFn(now),
  },
  (t) => [index("events_start_idx").on(t.startAt)],
);

/**
 * Who this Durable Object belongs to (single row, id=1). Absent on the
 * owner's object until they change a setting: null fields fall back to the
 * deployment's settings (env). storage "icloud" = events in iCloud (the
 * owner's via env, or the user's own via icloudCredentials); "local" =
 * events in this SQLite, shown through the ICS feed.
 */
export const profile = sqliteTable("profile", {
  id: integer("id").primaryKey().default(1),
  /** Where WhatsApp messages go, as WhatsApp reports it (not canonPhone). */
  phone: text("phone"),
  name: text("name"),
  storage: text("storage").$type<"icloud" | "local">().notNull().default("icloud"),
  tz: text("tz"),
  morningAt: text("morning_at"),
  eveningAt: text("evening_at"),
  defaultReminder: integer("default_reminder"),
  /** Minutes between task nags; 0 = off, null = deployment default. */
  taskNagMinutes: integer("task_nag_minutes"),
  /** Daily spending summary on/off (null = on). Week/month summaries always go out. */
  expenseDaily: integer("expense_daily", { mode: "boolean" }),
  /** HH:mm of the spending summaries; null = deployment default (22:30). */
  expenseAt: text("expense_at"),
  /** Monthly limit for all spending, in cents; null = none. */
  expenseBudget: integer("expense_budget"),
  /** webcal:// link of this user's ICS feed (storage "local" only). */
  feedUrl: text("feed_url"),
  /**
   * This user's own iCloud (storage "icloud" + phone set): Apple ID and
   * app-specific password, AES-GCM encrypted with CREDENTIALS_KEY. Null on
   * the owner's object, which uses the deployment's ICLOUD_* secrets.
   */
  icloudCredentials: text("icloud_credentials"),
  createdAt: ts("created_at").notNull().$defaultFn(now),
});

export type Profile = typeof profile.$inferSelect;

/** Registry (only in the "registry" object): who may use the bot. */
export const users = sqliteTable("users", {
  /** Canonical digits (Brazil's 9th digit dropped), see zapi.canonPhone. */
  phone: text("phone").primaryKey(),
  name: text("name"),
  /** Secret in the ICS feed URL (/cal/<token>.ics). */
  icsToken: text("ics_token").notNull().unique(),
  createdAt: ts("created_at").notNull().$defaultFn(now),
});

export type User = typeof users.$inferSelect;
