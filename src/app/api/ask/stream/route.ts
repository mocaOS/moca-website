import { getCortexKey, getChatLlmConfig } from "@/lib/cortex";
import { getAppSettings } from "@/lib/settings";
import { injectCortexAnalytics } from "@/lib/cortex-analytics";
import {
  recallMocaLibrary,
  buildChatMessages,
  buildLlmRequestBody,
  isTitleGenerationPrompt,
} from "@/lib/cortex-v2-chat";
import type { AskRequest } from "@/types";

export const dynamic = "force-dynamic";

// The Library proxy is anonymous and public by design; CORS lets trusted
// sibling surfaces (the API docs' chat widget at docs.museumofcryptoart.com)
// use it from the browser. There is no auth to leak — the Cortex key stays
// server-side either way.
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Request-ID",
  "Access-Control-Expose-Headers": "X-Request-ID, Retry-After",
  "Access-Control-Max-Age": "86400",
};

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

function sseLine(payload: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
}

/**
 * Native Cortex v2 SSE streaming chat endpoint for the MOCA Library.
 * Queries MOCA Cortex `/v1/recall` with the read-only `CORTEX_API_KEY` and
 * streams grounded, `[src_N]`-cited answers via the configured chat LLM.
 */
export async function POST(request: Request) {
  const apiKey = getCortexKey();
  if (!apiKey) {
    return new Response(
      JSON.stringify({ error: "Library is not configured (missing CORTEX_API_KEY)." }),
      { status: 503, headers: { "Content-Type": "application/json", ...CORS_HEADERS } }
    );
  }

  if (!getChatLlmConfig()) {
    return new Response(
      JSON.stringify({
        error: "Library chat is not configured (missing CORTEX_CHAT_LLM_API_KEY).",
      }),
      { status: 503, headers: { "Content-Type": "application/json", ...CORS_HEADERS } }
    );
  }

  const rawBody = await request.text();
  const enrichedBody = injectCortexAnalytics(
    rawBody,
    getAppSettings().cortexAnalyticsTemplate
  );

  let body: AskRequest;
  try {
    body = JSON.parse(enrichedBody) as AskRequest;
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body." }), {
      status: 400,
      headers: { "Content-Type": "application/json", ...CORS_HEADERS },
    });
  }

  const question = typeof body.question === "string" ? body.question.trim() : "";
  if (!question) {
    return new Response(JSON.stringify({ error: "question is required." }), {
      status: 400,
      headers: { "Content-Type": "application/json", ...CORS_HEADERS },
    });
  }

  const requestId = request.headers.get("x-request-id") ?? crypto.randomUUID();
  const isDeep = Boolean(body.use_agentic);
  const titleMode = isTitleGenerationPrompt(question);

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (payload: Record<string, unknown>) => {
        controller.enqueue(sseLine(payload));
      };

      try {
        let messages: Array<{ role: string; content: string }>;

        if (titleMode) {
          messages = [{ role: "user", content: question }];
        } else {
          send({
            status: {
              stage: "searching",
              message: isDeep
                ? "Running multi-hop graph recall across the MOCA Library…"
                : "Searching the MOCA Library…",
            },
          });

          const { status, sources } = await recallMocaLibrary({
            question,
            isDeep,
            useReranking: body.use_reranking !== false,
            requestId,
          });

          if (sources.length > 0) {
            send({ sources });
          }

          if (status === "nothing_known" || sources.length === 0) {
            send({
              content:
                "I couldn't find verified sources in the MOCA Library for that question. Try rephrasing or asking about specific artists, artworks, exhibitions, or essays in the archive.",
            });
            send({ done: true, refused: false, truncated: false });
            controller.close();
            return;
          }

          send({
            status: {
              stage: "generating",
              message: "Synthesizing cited answer…",
            },
          });

          messages = buildChatMessages(question, sources, body.conversation_history);
        }

        const { llm, body: llmBody } = buildLlmRequestBody({
          messages,
          stream: true,
          maxTokens: titleMode ? 48 : isDeep ? 2200 : 1400,
          temperature: titleMode ? 0.3 : 0.2,
        });

        const llmRes = await fetch(`${llm.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${llm.apiKey}`,
            "Accept-Encoding": "identity",
          },
          body: JSON.stringify(llmBody),
        });

        if (!llmRes.ok || !llmRes.body) {
          send({ error: `Answer generation failed (${llmRes.status}).` });
          controller.close();
          return;
        }

        const reader = llmRes.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        let truncated = false;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue;
            const dataStr = line.slice(5).trim();
            if (!dataStr || dataStr === "[DONE]") continue;
            try {
              const parsed = JSON.parse(dataStr) as {
                choices?: Array<{
                  delta?: { content?: string };
                  finish_reason?: string | null;
                }>;
              };
              const choice = parsed.choices?.[0];
              const delta = choice?.delta?.content;
              if (typeof delta === "string" && delta.length > 0) {
                send({ content: delta });
              }
              if (choice?.finish_reason === "length") {
                truncated = true;
              }
            } catch {
              // ignore non-JSON keepalives
            }
          }
        }

        send({ done: true, refused: false, truncated });
        controller.close();
      } catch (err) {
        console.error("MOCA Library stream error:", err);
        send({ error: err instanceof Error ? err.message : String(err) });
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Request-ID": requestId,
      ...CORS_HEADERS,
    },
  });
}
