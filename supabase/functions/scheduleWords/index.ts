import { createClient } from "jsr:@supabase/supabase-js";
import { type Picks, type Planned, planFor, type Profile } from "./plan.ts";

// Only people seen this recently are written to. Raise it to reach more.
const ACTIVE_WITHIN_DAYS = 90;
// A word is not sent to the same person again while its row is kept.
const KEEP_DAYS = 60;
const PAGE = 200; // Words are chosen per person, so keep each round short.
const NO_PICKS: Picks = { fresh: null, recall: null };
const DAY = 24 * 60 * 60 * 1000;
// PostgREST puts `.in()` values in the URL. A page of UUID user ids overshoots
// the hosted gateway limit (~16KB); a few hundred is already too many.
const IN_CHUNK = 100;
// sendWords only delivers unattempted rows from this window.
const SEND_WINDOW_MS = 2 * 60 * 60 * 1000;
// Rows about to become due may already sit in a sendWords fetch.
const SEND_GRACE_MS = 5 * 60 * 1000;

Deno.serve(async (req: Request) => {
  // verify_jwt also lets the public anon key through. Only the cron jobs may
  // run this, and they send the service role key.
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (
    !serviceKey ||
    req.headers.get("Authorization") !== `Bearer ${serviceKey}`
  ) {
    return new Response("Forbidden", { status: 403 });
  }

  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey);
  const now = new Date();
  const daysAgo = (days: number) =>
    new Date(now.getTime() - days * DAY).toISOString();

  try {
    const { error: cleanupError } = await supabase
      .from("word_notifications")
      .delete()
      .lt("scheduled_at", daysAgo(KEEP_DAYS));
    if (cleanupError) console.error("❌ Cleanup failed:", cleanupError.message);

    let users = 0;
    let planned = 0;
    let after: string | null = null;
    while (true) {
      let query = supabase
        .from("user_profiles")
        .select(
          "user_id, time_zone, daily_streak, last_active_date, daily_reminder_enabled, practice_reminder_enabled, new_word_notification_enabled, streak_reminder_enabled",
        )
        .eq("notifications_enabled", true)
        .gte("last_active_date", daysAgo(ACTIVE_WITHIN_DAYS))
        .order("user_id")
        .limit(PAGE);
      if (after) query = query.gt("user_id", after);
      const { data, error } = await query;
      if (error) throw new Error(`user_profiles: ${error.message}`);
      const page = (data ?? []) as Profile[];
      if (page.length === 0) break;

      const { data: words, error: wordError } = await supabase
        .rpc("notification_words", { p_user_ids: page.map((user) => user.user_id) });
      if (wordError) throw new Error(`notification_words: ${wordError.message}`);
      const picks = new Map<string, Picks>(
        ((words ?? []) as (Picks & { user_id: string })[]).map((row) => [row.user_id, row]),
      );

      const rows: Planned[] = page.flatMap((user) =>
        planFor(user, picks.get(user.user_id) ?? NO_PICKS, now)
      );
      const userIds = page.map((user) => user.user_id);
      // Cutoffs are taken per page so a long run does not delete rows that
      // became due (and may already have been fetched by sendWords) after
      // this job started.
      const pageNow = Date.now();
      const staleBefore = new Date(pageNow - SEND_WINDOW_MS).toISOString();
      const liveUntil = new Date(pageNow + SEND_GRACE_MS).toISOString();

      // Rows sendWords will never send still occupy (user_id, local_date,
      // slot). Drop them first so a rerun can insert a replacement. They
      // are already undeliverable, so a later insert failure loses nothing
      // sendable.
      for (let i = 0; i < userIds.length; i += IN_CHUNK) {
        const { error: staleError } = await supabase
          .from("word_notifications")
          .delete()
          .in("user_id", userIds.slice(i, i + IN_CHUNK))
          .is("attempted_at", null)
          .lte("scheduled_at", staleBefore);
        if (staleError) throw new Error(`replace: ${staleError.message}`);
      }

      // Write the new plan before touching any still-sendable future row.
      // ignoreDuplicates leaves an in-window due row (and a same-key future
      // row) in place: those times have not been missed yet. Conflict is on
      // slot, which reminder types share, so a type change is skipped here.
      const writePlan = async () => {
        for (let i = 0; i < rows.length; i += PAGE) {
          const { error: insertError } = await supabase
            .from("word_notifications")
            .upsert(rows.slice(i, i + PAGE), {
              onConflict: "user_id,local_date,slot",
              ignoreDuplicates: true,
            });
          if (insertError) throw new Error(`insert: ${insertError.message}`);
        }
      };
      await writePlan();

      // Future rows whose local_date or type is no longer planned, or whose
      // reminder time no longer matches, were left behind by a timezone
      // change or a moved next occurrence. Remove them only after the insert
      // so a failed write keeps the previous plan, then write again so a
      // freed slot actually stores the replacement.
      const plannedAt = new Map(
        rows.map((
          row,
        ) => [
          `${row.user_id}|${row.local_date}|${row.notification_type}`,
          row.scheduled_at,
        ]),
      );
      const obsolete: string[] = [];
      for (let i = 0; i < userIds.length; i += IN_CHUNK) {
        const { data: existing, error: existingError } = await supabase
          .from("word_notifications")
          .select("id, user_id, local_date, notification_type, scheduled_at")
          .in("user_id", userIds.slice(i, i + IN_CHUNK))
          .is("attempted_at", null)
          .gt("scheduled_at", liveUntil);
        if (existingError) throw new Error(`replace: ${existingError.message}`);
        for (const row of existing ?? []) {
          const nextAt = plannedAt.get(
            `${row.user_id}|${row.local_date}|${row.notification_type}`,
          );
          if (nextAt === undefined) {
            obsolete.push(row.id);
          } else if (
            row.notification_type !== "new_word" &&
            Date.parse(nextAt) !== Date.parse(row.scheduled_at)
          ) {
            obsolete.push(row.id);
          }
        }
      }
      for (let i = 0; i < obsolete.length; i += IN_CHUNK) {
        const { error: replaceError } = await supabase
          .from("word_notifications")
          .delete()
          .in("id", obsolete.slice(i, i + IN_CHUNK));
        if (replaceError) throw new Error(`replace: ${replaceError.message}`);
      }
      if (obsolete.length > 0) await writePlan();

      users += page.length;
      planned += rows.length;
      after = page[page.length - 1].user_id;
      if (page.length < PAGE) break;
    }

    console.log(`✨ Planned ${planned} notifications for ${users} users`);
    return Response.json({ users, planned });
  } catch (error) {
    console.error("❌ Scheduling failed:", error);
    return new Response("Scheduling failed", { status: 500 });
  }
});
