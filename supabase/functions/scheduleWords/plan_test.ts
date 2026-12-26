import { assertEquals } from "jsr:@std/assert@1";
import { nextOccurrence, planFor, type Profile } from "./plan.ts";

const words = [{ word: "apt", definition: "fitting" }];
const profile = (over: Partial<Profile> = {}): Profile => ({
  user_id: "u1",
  time_zone: "UTC",
  daily_streak: 0,
  last_active_date: null,
  daily_reminder_enabled: true,
  practice_reminder_enabled: true,
  new_word_notification_enabled: true,
  streak_reminder_enabled: true,
  ...over,
});
const midnight = new Date("2026-12-26T00:00:00Z");
const types = (p: Profile, now = midnight) =>
  planFor(p, words, now, () => 0).map((n) => n.notification_type);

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

Deno.test("never plans more than a word and one reminder", () => {
  assertEquals(types(profile()), ["new_word", "practice_reminder"]);
});

Deno.test("a streak kept yesterday gets the streak reminder", () => {
  assertEquals(
    types(profile({ daily_streak: 3, last_active_date: "2026-12-25T10:00:00Z" })),
    ["new_word", "streak_reminder"],
  );
});

Deno.test("an old streak is already lost, so it is not called at risk", () => {
  assertEquals(
    types(profile({ daily_streak: 3, last_active_date: "2026-12-01T10:00:00Z" })),
    ["new_word", "practice_reminder"],
  );
});

Deno.test("someone active today gets the plain daily reminder", () => {
  assertEquals(
    types(
      profile({ daily_streak: 3, last_active_date: "2026-12-26T10:00:00Z" }),
      new Date("2026-12-26T12:00:00Z"),
    ),
    ["new_word", "daily_reminder"],
  );
});

Deno.test("switched-off types are not planned", () => {
  assertEquals(
    types(profile({ practice_reminder_enabled: false, new_word_notification_enabled: false })),
    ["daily_reminder"],
  );
  assertEquals(
    types(profile({
      practice_reminder_enabled: false,
      new_word_notification_enabled: false,
      daily_reminder_enabled: false,
    })),
    [],
  );
});

Deno.test("everything planned is in the next 24 hours", () => {
  for (const time_zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "Asia/Kolkata", "UTC"]) {
    for (const r of [0, 0.5, 0.99]) {
      for (const n of planFor(profile({ time_zone }), words, midnight, () => r)) {
        const ahead = new Date(n.scheduled_at).getTime() - midnight.getTime();
        assertEquals(ahead > 0 && ahead <= 24 * 3_600_000, true);
      }
    }
  }
});
