export type NotificationType =
  | "daily_reminder"
  | "new_word"
  | "streak_reminder"
  | "recall_word"
  | "come_back";

export interface Profile {
  user_id: string;
  time_zone: string | null;
  daily_streak: number | null;
  last_active_date: string | null;
  daily_reminder_enabled: boolean | null;
  practice_reminder_enabled: boolean | null;
  new_word_notification_enabled: boolean | null;
  streak_reminder_enabled: boolean | null;
}

/** Words chosen for one person by the notification_words database function. */
export interface Picks {
  /** One they have not seen, at their level. */
  fresh: { id: string; word: string; definition: string } | null;
  /** One they have seen. */
  recall: { id: string; word: string } | null;
}

export interface Planned {
  user_id: string;
  notification_type: NotificationType;
  word_id: string | null;
  word: string | null;
  definition: string | null;
  scheduled_at: string;
  local_date: string;
}

const DAY = 24 * 60 * 60 * 1000;

function validZone(timeZone: string | null): string {
  try {
    new Intl.DateTimeFormat("en", { timeZone: timeZone ?? "UTC" });
    return timeZone ?? "UTC";
  } catch {
    return "UTC";
  }
}

/** YYYY-MM-DD on the wall calendar in `timeZone`. */
function localDate(timeZone: string, date: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone }).format(date);
}

/** Minutes east of UTC at that moment. */
function offsetMinutes(timeZone: string, date: Date): number {
  const name = new Intl.DateTimeFormat("en", { timeZone, timeZoneName: "shortOffset" })
    .formatToParts(date)
    .find((p) => p.type === "timeZoneName")?.value ?? "";
  const match = name.match(/^GMT([+-])(\d{1,2})(?::(\d{2}))?$/);
  if (!match) return 0;
  const minutes = Number(match[2]) * 60 + Number(match[3] ?? 0);
  return match[1] === "+" ? minutes : -minutes;
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}

/**
 * The next time the clock shows hour:minute in `timeZone`.
 *
 * The job runs at midnight UTC, when 9 AM has already gone by in the Americas,
 * so "today at 9" would be in the past there.
 */
export function nextOccurrence(
  timeZone: string | null,
  hour: number,
  minute: number,
  now: Date,
): { at: Date; localDate: string } {
  const zone = validZone(timeZone);
  const today = localDate(zone, now);
  const on = (date: string) => {
    const wall = Date.parse(`${date}T00:00:00Z`) + (hour * 60 + minute) * 60_000;
    // Ask for the offset near the target, not now: the clocks may change between.
    const guess = new Date(wall - offsetMinutes(zone, now) * 60_000);
    return new Date(wall - offsetMinutes(zone, guess) * 60_000);
  };
  const at = on(today);
  if (at > now) return { at, localDate: today };
  const tomorrow = addDays(today, 1);
  return { at: on(tomorrow), localDate: tomorrow };
}

/** Whether someone away this long hears from us on this day. */
function isQuietDay(daysAway: number): boolean {
  if (daysAway > 90) return true;
  if (daysAway > 30) return daysAway % 7 !== 1; // Once a week.
  return daysAway % 7 !== 1 && daysAway % 7 !== 4; // Twice a week.
}

/**
 * At most one word and one reminder per person. Someone away for more than a
 * week gets a single message, and less and less often.
 */
export function planFor(
  user: Profile,
  picks: Picks,
  now: Date,
  random: () => number = Math.random,
): Planned[] {
  if (!user.last_active_date) return [];
  const zone = validZone(user.time_zone);
  const plan: Planned[] = [];
  const add = (
    type: NotificationType,
    hour: number,
    minute = 0,
    word: { id: string; word: string; definition?: string } | null = null,
  ) => {
    const next = nextOccurrence(zone, hour, minute, now);
    plan.push({
      user_id: user.user_id,
      notification_type: type,
      word_id: word?.id ?? null,
      word: word?.word ?? null,
      definition: word?.definition ?? null,
      scheduled_at: next.at.toISOString(),
      local_date: next.localDate,
    });
  };
  // Between 9:00 and 20:59.
  const addNewWord = () =>
    add("new_word", 9 + Math.floor(random() * 12), Math.floor(random() * 60), picks.fresh);
  const wantsNewWord = user.new_word_notification_enabled && picks.fresh !== null;

  const lastActive = localDate(zone, new Date(user.last_active_date));
  const evening = nextOccurrence(zone, 18, 0, now).localDate;
  const daysAway = (Date.parse(evening) - Date.parse(lastActive)) / DAY;

  if (daysAway > 7) {
    if (isQuietDay(daysAway)) return [];
    if (user.practice_reminder_enabled) {
      if (picks.recall) add("recall_word", 18, 0, picks.recall);
      else add("come_back", 18);
    } else if (wantsNewWord) addNewWord();
    else if (user.daily_reminder_enabled) add("daily_reminder", 9);
    return plan;
  }

  if (wantsNewWord) addNewWord();

  const streakDay = nextOccurrence(zone, 20, 0, now).localDate;
  const isStreakAtRisk = (user.daily_streak ?? 0) > 0 && lastActive === addDays(streakDay, -1);
  if (user.streak_reminder_enabled && isStreakAtRisk) add("streak_reminder", 20);
  else if (user.practice_reminder_enabled && picks.recall) add("recall_word", 18, 0, picks.recall);
  else if (user.daily_reminder_enabled) add("daily_reminder", 9);

  return plan;
}
