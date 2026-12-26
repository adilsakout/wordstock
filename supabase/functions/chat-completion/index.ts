import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "@supabase/supabase-js";

const OPENAI_API_URL = "https://api.openai.com/v1/chat/completions";

// The server picks the model and bounds the size of a request. The apps send at
// most max_tokens 2000, for a quiz.
const MODEL = "gpt-4o-mini";
const DEFAULT_MAX_TOKENS = 1000;
const MAX_TOKENS = 2000;
const MAX_MESSAGES = 40;
const MAX_CHARS = 60_000;
const ROLES = ["system", "user", "assistant"];

interface ChatRequest {
  messages: Array<{ role: string; content: string }>;
  max_tokens?: number;
  temperature?: number;
  stream?: boolean;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json" },
    });
  }

  // verify_jwt also lets the public anon key through, so ask for a user.
  // Anonymous sign-ins count: that is how the apps sign in.
  const token = req.headers.get("Authorization")?.replace(/^Bearer /i, "");
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
  );
  const { data: { user } } = await supabase.auth.getUser(token ?? "");
  if (!user) {
    return new Response(JSON.stringify({ error: "Sign in required" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  const OPENAI_API_KEY = Deno.env.get("OPENAI_API_KEY");
  if (!OPENAI_API_KEY) {
    console.error("OPENAI_API_KEY not configured");
    return new Response(
      JSON.stringify({ error: "AI service not configured" }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }

  try {
    const body: ChatRequest = await req.json();

    if (
      !body.messages ||
      !Array.isArray(body.messages) ||
      body.messages.length === 0
    ) {
      return new Response(
        JSON.stringify({ error: "messages array is required" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    if (
      body.messages.length > MAX_MESSAGES ||
      !body.messages.every((m) =>
        ROLES.includes(m?.role) && typeof m.content === "string"
      ) ||
      body.messages.reduce((n, m) => n + m.content.length, 0) > MAX_CHARS
    ) {
      return new Response(
        JSON.stringify({ error: "messages are invalid or too long" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    const useStreaming = body.stream === true;
    const maxTokens = Math.floor(Number(body.max_tokens)) || DEFAULT_MAX_TOKENS;

    const openaiPayload = {
      model: MODEL,
      messages: body.messages.map(({ role, content }) => ({ role, content })),
      max_tokens: Math.min(Math.max(maxTokens, 1), MAX_TOKENS),
      temperature: body.temperature ?? 0.7,
      stream: useStreaming,
    };

    const openaiRes = await fetch(OPENAI_API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${OPENAI_API_KEY}`,
      },
      body: JSON.stringify(openaiPayload),
    });

    if (!openaiRes.ok) {
      const errorBody = await openaiRes.text();
      console.error(`OpenAI API error (${openaiRes.status}):`, errorBody);
      return new Response(
        JSON.stringify({ error: "AI service error", status: openaiRes.status }),
        { status: 502, headers: { "Content-Type": "application/json" } },
      );
    }

    // ── NON-STREAMING (original behaviour) ──────────────────────
    if (!useStreaming) {
      const openaiData = await openaiRes.json();
      const content = openaiData?.choices?.[0]?.message?.content;

      if (!content) {
        console.error(
          "Unexpected OpenAI response:",
          JSON.stringify(openaiData),
        );
        return new Response(
          JSON.stringify({ error: "Invalid AI response format" }),
          { status: 502, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(JSON.stringify({ content }), {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Connection": "keep-alive",
        },
      });
    }

    // ── STREAMING: pipe SSE from OpenAI to the client ───────────
    const respBody = openaiRes.body;
    if (!respBody) {
      return new Response(
        JSON.stringify({ error: "No response body from AI service" }),
        { status: 502, headers: { "Content-Type": "application/json" } },
      );
    }

    const reader = respBody.getReader();
    const encoder = new TextEncoder();

    const sseStream = new ReadableStream({
      async start(controller) {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
              break;
            }
            // Forward raw SSE chunks from OpenAI
            controller.enqueue(value);
          }
        } catch (err) {
          console.error("Streaming error:", err);
          controller.error(err);
        }
      },
      cancel() {
        reader.cancel();
      },
    });

    return new Response(sseStream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
      },
    });
  } catch (err) {
    console.error("Edge function error:", err);
    return new Response(
      JSON.stringify({ error: "Internal server error" }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }
});
