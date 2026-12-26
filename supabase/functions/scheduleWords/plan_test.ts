import { assertEquals } from "jsr:@std/assert@1";
import { nextOccurrence, type Picks, planFor, type Profile } from "./plan.ts";

const picks: Picks = {
  fresh: { id: "w1", word: "apt", definition: "fitting" },
  recall: { id: "w2", word: "ephemeral" },
};
const midnight = new Date("2026-12-26T00:00:00Z");
const daysAgo = (days: number) => new Date(midnight.getTime() - days * 86_400_000).toISOString();
const profile = (over: Partial<Profile> = {}): Profile => ({
  user_id: "u1",
  time_zone: "UTC",
  daily_streak: 0,
  last_active_date: daysAgo(3),
  daily_reminder_enabled: true,
  practice_reminder_enabled: true,
  new_word_notification_enabled: true,
  streak_reminder_enabled: true,
  ...over,
});
const types = (p: Profile, now = midnight, given = picks) =>
  planFor(p, given, now, () => 0).map((n) => n.notification_type);

Deno.test("a time still ahead today is used today", () => {
  const next = nextOccurrence("Asia/Taipei", 9, 0, midnight); // 08:00 there
  assertEquals(next.at.toISOString(), "2026-12-26T01:00:00.000Z");
  assertEquals(next.localDate, "2026-12-26");
});

Deno.test("9 AM in New York is tomorrow when it is already evening there", () => {
  const next = nextOccurrence("America/New_York", 9, 0, midnight); // 19:00 on the 25th
  assertEquals(next.at.toISOString(), "2026-12-26T14:00:00.000Z");
  assertEquals(next.localDate, "2026-12-26");
});

Deno.test("uses the offset of the day it lands on when clocks change", () => {
  const next = nextOccurrence("America/New_York", 9, 0, new Date("2026-03-08T00:00:00Z"));
  assertEquals(next.at.toISOString(), "2026-03-08T13:00:00.000Z");
});

Deno.test("an unknown time zone falls back to UTC", () => {
  assertEquals(
    nextOccurrence("Nope/Nowhere", 9, 0, midnight).at.toISOString(),
    "2026-12-26T09:00:00.000Z",
  );
});

Deno.test("an active person gets a new word and one reminder", () => {
  const plan = planFor(profile(), picks, midnight, () => 0);
  assertEquals(plan.map((n) => [n.notification_type, n.word, n.word_id]), [
    ["new_word", "apt", "w1"],
    ["recall_word", "ephemeral", "w2"],
  ]);
});

Deno.test("a streak at risk comes before everything else", () => {
  assertEquals(
    types(profile({ daily_streak: 3, last_active_date: daysAgo(1) })),
    ["new_word", "streak_reminder"],
  );
});

Deno.test("a streak that is already lost is not called at risk", () => {
  assertEquals(types(profile({ daily_streak: 3, last_active_date: daysAgo(5) })), [
    "new_word",
    "recall_word",
  ]);
});

Deno.test("with no word to remember, the daily reminder is used", () => {
  assertEquals(types(profile(), midnight, { ...picks, recall: null }), [
    "new_word",
    "daily_reminder",
  ]);
});

Deno.test("no new word is planned when none is left", () => {
  assertEquals(types(profile(), midnight, { ...picks, fresh: null }), ["recall_word"]);
});

/** How many notifications come in the week that starts `days` days away. */
function perWeek(days: number, over: Partial<Profile> = {}, given = picks): string[] {
  return Array.from({ length: 7 }, (_, i) =>
    types(profile({ last_active_date: daysAgo(days + i), ...over }), midnight, given)).flat();
}

Deno.test("away 8 to 30 days: one message, twice a week", () => {
  assertEquals(perWeek(8), ["recall_word", "recall_word"]);
  assertEquals(perWeek(24), ["recall_word", "recall_word"]);
});

Deno.test("away 31 to 90 days: one message a week", () => {
  assertEquals(perWeek(31), ["recall_word"]);
  assertEquals(perWeek(84), ["recall_word"]);
});

Deno.test("away more than 90 days, or never active: nothing", () => {
  assertEquals(perWeek(91), []);
  assertEquals(types(profile({ last_active_date: null })), []);
});

Deno.test("away with nothing to remember: come back", () => {
  assertEquals(perWeek(31, {}, { ...picks, recall: null }), ["come_back"]);
});

Deno.test("switched-off types are not planned", () => {
  const off = { practice_reminder_enabled: false, new_word_notification_enabled: false };
  assertEquals(types(profile(off)), ["daily_reminder"]);
  assertEquals(types(profile({ ...off, daily_reminder_enabled: false })), []);
  // Someone away who only wants new words still hears from us, just as rarely.
  assertEquals(perWeek(31, { practice_reminder_enabled: false }), ["new_word"]);
});

Deno.test("everything planned is in the next 24 hours", () => {
  for (const time_zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "Asia/Kolkata", "UTC"]) {
    for (const r of [0, 0.5, 0.99]) {
      const plan = planFor(profile({ time_zone }), picks, midnight, () => r);
      assertEquals(plan.length, 2);
      for (const n of plan) {
        const ahead = new Date(n.scheduled_at).getTime() - midnight.getTime();
        assertEquals(ahead > 0 && ahead <= 24 * 3_600_000, true);
      }
    }
  }
});
