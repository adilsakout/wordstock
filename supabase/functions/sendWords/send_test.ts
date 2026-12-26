import { assertEquals } from "jsr:@std/assert@1";
import { type Due, type Outcome, pushBody, readReply, shouldSend, sendDue } from "./send.ts";

const now = new Date("2026-12-26T20:00:00Z");
const due = (over: Partial<Due> = {}, settings: Partial<Due["user_profiles"]> = {}): Due => ({
  id: "n1",
  user_id: "u1",
  notification_type: "daily_reminder",
  word: null,
  definition: null,
  local_date: "2026-12-26",
  user_profiles: {
    notifications_enabled: true,
    daily_reminder_enabled: true,
    practice_reminder_enabled: true,
    new_word_notification_enabled: true,
    streak_reminder_enabled: true,
    last_active_date: null,
    time_zone: "UTC",
    daily_streak: 0,
    onesignal_id: null,
    ...settings,
  },
  ...over,
});

Deno.test("addresses the person by Supabase user id, on push only", () => {
  const body = pushBody(due(), "app");
  // Flutter registers the id in lowercase, the native app in capitals.
  assertEquals(body.include_aliases, { external_id: ["u1", "U1"] });
  assertEquals(body.target_channel, "push");
  assertEquals(body.idempotency_key, "n1");
  assertEquals("include_subscription_ids" in body, false);
});

Deno.test("does not target a stored OneSignal id, which may belong to someone else", () => {
  const body = pushBody(due({}, { onesignal_id: "os1" }), "app");
  assertEquals(body.include_aliases, { external_id: ["u1", "U1"] });
});

Deno.test("a new word uses the word and its meaning", () => {
  const body = pushBody(due({ notification_type: "new_word", word: "apt", definition: "fitting" }), "app");
  assertEquals([body.headings.en, body.contents.en], ["apt", "fitting"]);
});

Deno.test("the streak message shows the real number of days", () => {
  const streak = (days: number) =>
    pushBody(due({ notification_type: "streak_reminder" }, { daily_streak: days }), "app").headings;
  assertEquals(streak(6).en, "Keep your 6-day streak 🔥");
  assertEquals(streak(6).fr, "Gardez votre série de 6 jours 🔥");
  assertEquals(streak(1).en, "Your streak has started 🔥");
});

Deno.test("asks about the word, in every language", () => {
  const row = due({ notification_type: "recall_word", word: "$& apt", local_date: "2026-12-27" });
  const { headings } = pushBody(row, "app");
  assertEquals(headings.en, "Do you remember “$& apt”?");
  for (const text of Object.values(headings)) assertEquals(text.includes("$& apt"), true);
});

Deno.test("the wording changes from one day to the next", () => {
  const on = (local_date: string) =>
    pushBody(due({ notification_type: "recall_word", word: "apt", local_date }), "app").headings.en;
  assertEquals(on("2026-12-26") === on("2026-12-27"), false);
  assertEquals(on("2026-12-26"), on("2026-12-28"));
});

Deno.test("rows planned before this version still get a true message", () => {
  const body = pushBody(due({ notification_type: "practice_reminder" }), "app");
  assertEquals(body.headings.en, "Got a minute for a new word?");
});

Deno.test("respects switches turned off after planning", () => {
  assertEquals(shouldSend(due(), now), true);
  assertEquals(shouldSend(due({}, { notifications_enabled: false }), now), false);
  assertEquals(shouldSend(due({}, { daily_reminder_enabled: false }), now), false);
});

Deno.test("does not nag someone who already practised today", () => {
  const active = { last_active_date: "2026-12-26T08:00:00Z" };
  assertEquals(shouldSend(due({ notification_type: "streak_reminder" }, active), now), false);
  assertEquals(shouldSend(due({ notification_type: "practice_reminder" }, active), now), false);
  assertEquals(shouldSend(due({ notification_type: "recall_word" }, active), now), false);
  assertEquals(shouldSend(due({ notification_type: "come_back" }, active), now), false);
  assertEquals(shouldSend(due({ notification_type: "new_word" }, active), now), true);
});

Deno.test("reads OneSignal's replies", () => {
  assertEquals(readReply(200, { id: "x" }), { kind: "sent" });
  assertEquals(readReply(200, { id: "", errors: ["All included players are not subscribed"] }).kind, "failed");
  assertEquals(readReply(200, { errors: { invalid_aliases: { external_id: ["u1"] } } }).kind, "failed");
  assertEquals(readReply(200, {}).kind, "failed");
  // Most people are known by only one spelling, so the other is reported.
  assertEquals(readReply(200, { id: "x", errors: { invalid_aliases: { external_id: ["U1"] } } }).kind, "sent");
  assertEquals(readReply(400, { errors: ["bad"] }).kind, "failed");
  assertEquals(readReply(429, {}).kind, "retry");
  assertEquals(readReply(503, {}).kind, "retry");
  // A bad key is our fault, not the person's: keep the row and shout.
  assertEquals(readReply(401, {}).kind, "retry");
  assertEquals(readReply(403, {}).kind, "retry");
});

function setup(pages: Due[][], reply: (n: Due) => Outcome) {
  const saved: [string, Outcome][] = [];
  const sent: string[] = [];
  let fetches = 0;
  const deps = {
    fetchDue: () => Promise.resolve(pages[fetches++] ?? []),
    push: (n: Due) => {
      sent.push(n.id);
      return Promise.resolve(reply(n));
    },
    save: (id: string, o: Outcome) => {
      saved.push([id, o]);
      return Promise.resolve();
    },
  };
  return { deps, saved, sent, fetches: () => fetches };
}

Deno.test("records sent, failed and skipped, and leaves retries waiting", async () => {
  const rows = [
    due({ id: "ok" }),
    due({ id: "bad" }),
    due({ id: "later" }),
    due({ id: "off" }, { notifications_enabled: false }),
  ];
  const { deps, saved, sent } = setup([rows], (n) =>
    n.id === "ok" ? { kind: "sent" }
      : n.id === "bad" ? { kind: "failed", error: "no" }
      : { kind: "retry", error: "503" });
  const totals = await sendDue(deps, now, 1000);
  assertEquals(totals, { sent: 1, failed: 1, skipped: 1, retry: 1 });
  assertEquals(saved.map(([id]) => id).sort(), ["bad", "off", "ok"]);
  assertEquals(sent.includes("off"), false);
});

Deno.test("keeps going while pages are full", async () => {
  const { deps, fetches } = setup([[due({ id: "a" })], [due({ id: "b" })]], () => ({ kind: "sent" }));
  assertEquals((await sendDue(deps, now, 1)).sent, 2);
  assertEquals(fetches(), 3);
});

Deno.test("does not fetch the same retries forever", async () => {
  const same = [due({ id: "a" })];
  const { deps, fetches } = setup([same, same, same], () => ({ kind: "retry", error: "503" }));
  assertEquals((await sendDue(deps, now, 1)).retry, 1);
  assertEquals(fetches(), 2);
});

Deno.test("later pages are still sent when an earlier row is retried", async () => {
  const a = due({ id: "a" });
  const b = due({ id: "b" });
  const { deps, sent } = setup(
    [[a], [a, b]],
    (n) => n.id === "a" ? { kind: "retry", error: "503" } : { kind: "sent" },
  );
  assertEquals(await sendDue(deps, now, 1), { sent: 1, failed: 0, skipped: 0, retry: 1 });
  assertEquals(sent, ["a", "b"]);
});
