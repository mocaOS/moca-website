import "server-only";

// The MOCA Library talks to a Cortex backend with least-privilege keys:
// - CORTEX_API_KEY: single read-only key for public Library recall & document viewer
// - CORTEX_MANAGEMENT_API_KEY: ingest-role key for approved community submissions
// - CORTEX_ADMIN_API_KEY: admin-role key for per-holder Library API key CRUD
// - CORTEX_CHAT_LLM_*: OpenAI-compatible chat synthesis model (e.g. Venice.ai)

export function getCortexUrl(): string {
  return (process.env.CORTEX_API_URL || "http://localhost:8787").replace(/\/+$/, "");
}

export function getCortexKey(): string | null {
  return process.env.CORTEX_API_KEY?.trim() || null;
}

export function getCortexManagementKey(): string | null {
  return process.env.CORTEX_MANAGEMENT_API_KEY?.trim() || null;
}

export function getCortexAdminKey(): string | null {
  return process.env.CORTEX_ADMIN_API_KEY?.trim() || null;
}

export interface ChatLlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  isVenice: boolean;
}

export function getChatLlmConfig(): ChatLlmConfig | null {
  const apiKey =
    process.env.CORTEX_CHAT_LLM_API_KEY?.trim() ||
    process.env.VENICE_API_KEY?.trim() ||
    null;
  if (!apiKey) return null;
  const baseUrl = (
    process.env.CORTEX_CHAT_LLM_BASE_URL?.trim() ||
    "https://api.venice.ai/api/v1"
  ).replace(/\/+$/, "");
  const model =
    process.env.CORTEX_CHAT_LLM_MODEL?.trim() ||
    "deepseek-v4-1-flash-1017-uncensored";
  return {
    baseUrl,
    apiKey,
    model,
    isVenice: /(?:^|\/\/|\.)venice\.ai(?:\/|:|$)/i.test(baseUrl),
  };
}
