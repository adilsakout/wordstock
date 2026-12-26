import { MESSAGES, type Texts } from "./messages.ts";

export interface Due {
  id: string;
  user_id: string;
  notification_type:
    | "daily_reminder"
    | "practice_reminder"
    | "new_word"
    | "streak_reminder"
    | "recall_word"
    | "come_back";
  word: string | null;
  definition: string | null;
  local_date: string | null;
  user_profiles: {
    notifications_enabled: boolean | null;
    daily_reminder_enabled: boolean | null;
    practice_reminder_enabled: boolean | null;
    new_word_notification_enabled: boolean | null;
    streak_reminder_enabled: boolean | null;
    last_active_date: string | null;
    time_zone: string | null;
    daily_streak: number | null;
    onesignal_id: string | null;
  };
}

export type Outcome =
  | { kind: "sent" }
  | { kind: "skipped" }
  | { kind: "failed"; error: string }
  | { kind: "retry"; error: string };

export type Totals = Record<Outcome["kind"], number>;

export interface Deps {
  /** Due rows nobody has handled yet, oldest first. */
  fetchDue: () => Promise<Due[]>;
  push: (row: Due) => Promise<Outcome>;
  save: (id: string, outcome: Outcome) => Promise<void>;
}

const PARALLEL = 20;

function fill(texts: Texts, values: Record<string, string>): Texts {
  const filled = Object.entries(texts).map(([language, text]) => [
    language,
    text.replace(/\{(\w+)\}/g, (all, name) => values[name] ?? all),
  ]);
  return Object.fromEntries(filled);
}

function messageFor(row: Due): { title: Texts; text: Texts } {
  // The wording alternates from one day to the next.
  const isEven = Math.floor(Date.parse(row.local_date ?? "1970-01-01") / 86_400_000) % 2 === 0;
  switch (row.notification_type) {
    case "new_word":
      // Definitions are only in English.
      return {
        title: { en: row.word || "New word" },
        text: { en: row.definition || "Learn a new word today!" },
      };
    case "streak_reminder":
      return (row.user_profiles.daily_streak ?? 0) > 1 ? MESSAGES.streak_days : MESSAGES.streak_new;
    case "recall_word":
      return isEven ? MESSAGES.recall_a : MESSAGES.recall_b;
    case "daily_reminder":
      return isEven ? MESSAGES.daily_a : MESSAGES.daily_b;
    case "practice_reminder": // No longer planned, but some may still be waiting.
    case "come_back":
      return MESSAGES.come_back;
  }
}

export function pushBody(row: Due, appId: string) {
  const { title, text } = messageFor(row);
  const values = { word: row.word ?? "", days: String(row.user_profiles.daily_streak ?? 0) };
  return {
    app_id: appId,
    include_aliases: {
      // Both apps call OneSignal.login with the Supabase user id: Flutter in
      // lowercase, the native app in capitals. OneSignal tells them apart.
      // Do not also target onesignal_id: include_aliases unions every alias,
      // and a stored id can still belong to a previous account on the device
      // if login never completed.
      external_id: [row.user_id.toLowerCase(), row.user_id.toUpperCase()],
    },
    target_channel: "push",
    headings: fill(title, values),
    contents: fill(text, values),
    // A repeat of the same row is not delivered twice.
    idempotency_key: row.id,
  };
}

function isActiveToday(profile: Due["user_profiles"], now: Date): boolean {
  if (!profile.last_active_date) return false;
  const day = (date: Date) => {
    try {
      return new Intl.DateTimeFormat("en-CA", { timeZone: profile.time_zone ?? "UTC" }).format(date);
    } catch {
      return date.toISOString().slice(0, 10);
    }
  };
  return day(new Date(profile.last_active_date)) === day(now);
}

/** Settings and activity may have changed since the row was planned. */
export function shouldSend(row: Due, now: Date): boolean {
  const profile = row.user_profiles;
  if (!profile.notifications_enabled) return false;
  switch (row.notification_type) {
    case "daily_reminder":
      return profile.daily_reminder_enabled === true;
    case "practice_reminder":
    case "recall_word":
    case "come_back":
      return profile.practice_reminder_enabled === true && !isActiveToday(profile, now);
    case "new_word":
      return profile.new_word_notification_enabled === true;
    case "streak_reminder":
      return profile.streak_reminder_enabled === true && !isActiveToday(profile, now);
  }
}

/** OneSignal answers 200 without an id when it reached nobody. */
export function readReply(status: number, reply: { id?: string; errors?: unknown }): Outcome {
  const error = `${status} ${JSON.stringify(reply.errors ?? reply)}`.slice(0, 300);
  // 401 and 403 mean our key is wrong, which is no reason to drop the row.
  if (status >= 500 || [401, 403, 429].includes(status)) return { kind: "retry", error };
  if (status >= 400 || !reply.id) return { kind: "failed", error };
  return { kind: "sent" };
}

export async function sendDue(deps: Deps, now: Date, pageSize: number): Promise<Totals> {
  const totals: Totals = { sent: 0, skipped: 0, failed: 0, retry: 0 };
  const seen = new Set<string>();
  while (true) {
    const page = await deps.fetchDue();
    const fresh = page.filter((row) => !seen.has(row.id));
    // Retries stay due. Ignore ones we already tried this run so later
    // pages can still be sent instead of looping on the same rows.
    if (fresh.length === 0) return totals;
    for (let i = 0; i < fresh.length; i += PARALLEL) {
      await Promise.all(fresh.slice(i, i + PARALLEL).map(async (row) => {
        seen.add(row.id);
        const outcome: Outcome = shouldSend(row, now) ? await deps.push(row) : { kind: "skipped" };
        totals[outcome.kind] += 1;
        if (outcome.kind !== "retry") await deps.save(row.id, outcome);
      }));
    }
    if (page.length < pageSize) return totals;
  }
}
