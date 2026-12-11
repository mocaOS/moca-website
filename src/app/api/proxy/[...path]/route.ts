import { getCortexUrl, getCortexKey } from "@/lib/cortex";
import {
  recallMocaLibrary,
  buildChatMessages,
  buildLlmRequestBody,
  fetchDocumentContentFromV2,
} from "@/lib/cortex-v2-chat";
import type { AskRequest } from "@/types";

export const dynamic = "force-dynamic";

async function proxyRequest(request: Request, method: string) {
  const apiKey = getCortexKey();
  if (!apiKey) {
    return new Response(
      JSON.stringify({ error: "Library is not configured (missing CORTEX_API_KEY)." }),
      { status: 503, headers: { "Content-Type": "application/json" } }
    );
  }

  const url = new URL(request.url);
  const upstreamPath = url.pathname.replace(/^\/api\/proxy/, "");
  const requestId = request.headers.get("x-request-id") ?? crypto.randomUUID();

  // 1. GET /api/collections -> MOCA Library logical collections (v2 unifies scopes)
  if (method === "GET" && upstreamPath === "/api/collections") {
    return Response.json(
      {
        collections: [
          { id: "default", name: "Default", description: "MOCA Library core archive" },
          { id: "Collective", name: "Collective", description: "Community-submitted documents" },
          { id: "Youtube", name: "Youtube", description: "Video & interview transcripts" },
        ],
      },
      { headers: { "X-Request-ID": requestId } }
    );
  }

  // 2. GET /api/documents/:id/content -> Cortex v2 /v1/evidence/:id + /v1/evidence/by-source
  const docMatch = /^\/api\/documents\/([^/]+)\/content$/.exec(upstreamPath);
  if (method === "GET" && docMatch) {
    const documentId = decodeURIComponent(docMatch[1]);
    if (!/^[\w.-]+$/.test(documentId)) {
      return Response.json({ error: "Invalid document id" }, { status: 400 });
    }
    try {
      const result = await fetchDocumentContentFromV2(documentId, requestId);
      return Response.json(result.body, {
        status: result.status,
        headers: { "X-Request-ID": requestId },
      });
    } catch (err) {
      console.error("Document content v2 error:", err);
      return Response.json({ error: String(err) }, { status: 502 });
    }
  }

  // 3. POST /api/ask -> non-streaming Cortex v2 recall + LLM synthesis fallback
  if (method === "POST" && upstreamPath === "/api/ask") {
    try {
      const body = (await request.json()) as AskRequest;
      const question = typeof body.question === "string" ? body.question.trim() : "";
      if (!question) {
        return Response.json({ error: "question is required" }, { status: 400 });
      }
      const { status, sources } = await recallMocaLibrary({
        question,
        isDeep: Boolean(body.use_agentic),
        useReranking: body.use_reranking !== false,
        requestId,
      });
      if (status === "nothing_known" || sources.length === 0) {
        return Response.json(
          {
            answer:
              "I couldn't find verified sources in the MOCA Library for that question.",
            sources: [],
            refused: false,
            truncated: false,
          },
          { headers: { "X-Request-ID": requestId } }
        );
      }
      const messages = buildChatMessages(question, sources, body.conversation_history);
      const { llm, body: llmBody } = buildLlmRequestBody({
        messages,
        stream: false,
        maxTokens: 1400,
      });
      const llmRes = await fetch(`${llm.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${llm.apiKey}`,
        },
        body: JSON.stringify(llmBody),
      });
      if (!llmRes.ok) {
        return Response.json(
          { error: `Answer generation failed (${llmRes.status})` },
          { status: 502 }
        );
      }
      const json = (await llmRes.json()) as {
        choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
      };
      const choice = json.choices?.[0];
      return Response.json(
        {
          answer: choice?.message?.content ?? "",
          sources,
          refused: false,
          truncated: choice?.finish_reason === "length",
        },
        { headers: { "X-Request-ID": requestId } }
      );
    } catch (err) {
      console.error("Non-streaming /api/ask v2 error:", err);
      return Response.json({ error: String(err) }, { status: 502 });
    }
  }

  // Fallback passthrough for any other Cortex endpoint
  const apiUrl = getCortexUrl();
  const upstream = `${apiUrl}${upstreamPath}${url.search}`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-API-Key": apiKey,
    "X-Request-ID": requestId,
  };
  const bodyText =
    method !== "GET" && method !== "HEAD" ? await request.text() : undefined;

  try {
    const res = await fetch(upstream, {
      method,
      headers,
      ...(bodyText !== undefined ? { body: bodyText } : {}),
    });
    const responseHeaders: Record<string, string> = {
      "Content-Type": res.headers.get("Content-Type") || "application/json",
      "X-Request-ID": requestId,
    };
    const retryAfter = res.headers.get("Retry-After");
    if (retryAfter) responseHeaders["Retry-After"] = retryAfter;
    return new Response(res.body, { status: res.status, headers: responseHeaders });
  } catch (err) {
    console.error(`Proxy error [${method} ${upstream}]:`, err);
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    });
  }
}

export async function GET(request: Request) {
  return proxyRequest(request, "GET");
}

export async function POST(request: Request) {
  return proxyRequest(request, "POST");
}
