import { createClient } from "jsr:@supabase/supabase-js";
import { type Due, type Outcome, pushBody, readReply, sendDue } from "./send.ts";

// Older rows are never sent: a morning reminder is no use at night.
const WINDOW_HOURS = 2;
const PAGE = 1000; // The API never returns more rows than this.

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
  const appId = Deno.env.get("ONESIGNAL_APP_ID")!;
  const apiKey = Deno.env.get("ONESIGNAL_API_KEY")!;
  const now = new Date();

  const fetchDue = async (): Promise<Due[]> => {
    const { data, error } = await supabase
      .from("word_notifications")
      .select(
        "id, user_id, notification_type, word, definition, local_date, user_profiles!inner(notifications_enabled, daily_reminder_enabled, practice_reminder_enabled, new_word_notification_enabled, streak_reminder_enabled, last_active_date, time_zone, daily_streak, onesignal_id)",
      )
      .is("attempted_at", null)
      .lte("scheduled_at", now.toISOString())
      .gt("scheduled_at", new Date(now.getTime() - WINDOW_HOURS * 3_600_000).toISOString())
      // Oldest first: the two-hour window drops those rows first.
      .order("scheduled_at", { ascending: true })
      .limit(PAGE);
    if (error) throw new Error(`fetch: ${error.message}`);
    return (data ?? []) as unknown as Due[];
  };

  const push = async (row: Due): Promise<Outcome> => {
    try {
      const response = await fetch("https://api.onesignal.com/notifications?c=push", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Key ${apiKey}` },
        body: JSON.stringify(pushBody(row, appId)),
        signal: AbortSignal.timeout(10_000),
      });
      return readReply(response.status, await response.json().catch(() => ({})));
    } catch (error) {
      return { kind: "retry", error: error instanceof Error ? error.message : String(error) };
    }
  };

  const save = async (id: string, outcome: Outcome): Promise<void> => {
    const { error } = await supabase
      .from("word_notifications")
      .update({
        attempted_at: new Date().toISOString(),
        sent: outcome.kind === "sent",
        error: outcome.kind === "failed" ? outcome.error : outcome.kind === "skipped" ? "skipped" : null,
      })
      .eq("id", id);
    // Stop here: an unsaved row would be fetched again on the next page.
    if (error) throw new Error(`save: ${error.message}`);
  };

  let lastRetry = "";
  try {
    const totals = await sendDue(
      {
        fetchDue,
        push: async (row) => {
          const outcome = await push(row);
          if (outcome.kind === "retry") lastRetry = outcome.error;
          return outcome;
        },
        save,
      },
      now,
      PAGE,
    );
    console.log("📬 Totals:", JSON.stringify(totals));
    if (totals.retry > 0) {
      console.error(`❌ ${totals.retry} could not be sent, last reason: ${lastRetry}`);
      return Response.json(totals, { status: 502 });
    }
    return Response.json(totals);
  } catch (error) {
    console.error("❌ Sending failed:", error);
    return new Response("Sending failed", { status: 500 });
  }
});
