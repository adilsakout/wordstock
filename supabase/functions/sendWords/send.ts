export interface Due {
  id: string;
  user_id: string;
  notification_type: "daily_reminder" | "practice_reminder" | "new_word" | "streak_reminder";
  word: string | null;
  definition: string | null;
  user_profiles: {
    notifications_enabled: boolean | null;
    daily_reminder_enabled: boolean | null;
    practice_reminder_enabled: boolean | null;
    new_word_notification_enabled: boolean | null;
    streak_reminder_enabled: boolean | null;
    last_active_date: string | null;
    time_zone: string | null;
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

function content(row: Due): { heading: string; body: string } {
  switch (row.notification_type) {
    case "daily_reminder":
      return {
        heading: "Daily Practice Reminder 📚",
        body: "Time to expand your vocabulary! Start your daily practice session now.",
      };
    case "practice_reminder":
      return {
        heading: "Don't Break Your Streak! 🔥",
        body: "You haven't practiced recently. Keep your learning momentum going!",
      };
    case "new_word":
      return {
        heading: row.word || "New Word",
        body: row.definition || "Learn a new word today!",
      };
    case "streak_reminder":
      return {
        heading: "Streak Alert! ⚡",
        body: "Your learning streak is at risk! Practice now to keep it alive.",
      };
  }
}

export function pushBody(row: Due, appId: string) {
  const { heading, body } = content(row);
  const aliases: Record<string, string[]> = {
    // Both apps call OneSignal.login with the Supabase user id: Flutter in
    // lowercase, the native app in capitals. OneSignal tells them apart.
    external_id: [row.user_id.toLowerCase(), row.user_id.toUpperCase()],
  };
  // Restored sessions may never have called login, so the alias is missing.
  // The stored OneSignal user id still finds those people.
  if (row.user_profiles.onesignal_id) {
    aliases.onesignal_id = [row.user_profiles.onesignal_id];
  }
  return {
    app_id: appId,
    include_aliases: aliases,
    target_channel: "push",
    headings: { en: heading },
    contents: { en: body },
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
