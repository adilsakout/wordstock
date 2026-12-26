import { createClient } from "jsr:@supabase/supabase-js";
import { type Planned, planFor, type Profile, type Word } from "./plan.ts";

// Only people seen this recently are written to. Raise it to reach more.
const ACTIVE_WITHIN_DAYS = 90;
const KEEP_DAYS = 14;
const PAGE = 1000; // The API never returns more rows than this.
const DAY = 24 * 60 * 60 * 1000;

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
  const daysAgo = (days: number) => new Date(now.getTime() - days * DAY).toISOString();

  try {
    const { error: cleanupError } = await supabase
      .from("word_notifications")
      .delete()
      .lt("scheduled_at", daysAgo(KEEP_DAYS));
    if (cleanupError) console.error("❌ Cleanup failed:", cleanupError.message);

    const { data: words, error: wordError } = await supabase
      .from("words")
      .select("word, definition")
      .limit(PAGE);
    if (wordError) throw new Error(`words: ${wordError.message}`);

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

      const rows: Planned[] = page.flatMap((user) => planFor(user, (words ?? []) as Word[], now));
      // Upsert only conflicts on the same local_date. A rerun after the next
      // time moved to another day, or after a timezone change, would otherwise
      // leave both the old row and the new one eligible to send. Already-due
      // rows stay: this planner never recreates a time that has passed.
      const { error: replaceError } = await supabase
        .from("word_notifications")
        .delete()
        .in("user_id", page.map((user) => user.user_id))
        .is("attempted_at", null)
        .gt("scheduled_at", now.toISOString());
      if (replaceError) throw new Error(`replace: ${replaceError.message}`);
      for (let i = 0; i < rows.length; i += PAGE) {
        // A second run on the same day adds nothing once the old row is gone.
        const { error: insertError } = await supabase
          .from("word_notifications")
          .upsert(rows.slice(i, i + PAGE), {
            onConflict: "user_id,local_date,slot",
            ignoreDuplicates: true,
          });
        if (insertError) throw new Error(`insert: ${insertError.message}`);
      }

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
