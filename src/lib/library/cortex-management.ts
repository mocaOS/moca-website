import "server-only";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { getCortexUrl, getCortexManagementKey } from "@/lib/cortex";

/**
 * Write-side Cortex v2 client for promoting wallet-submitted & admin-approved
 * documents and URLs into the MOCA Library ("Collective"). Uses the dedicated
 * `ingest`-role `CORTEX_MANAGEMENT_API_KEY` exclusively — never the read-only
 * chat key or admin key.
 */

const COLLECTIVE_NAME = process.env.CORTEX_COLLECTIVE_COLLECTION || "Collective";

export const MAX_SUBMISSION_BYTES = 20 * 1024 * 1024;
export const ALLOWED_EXTENSIONS = [".pdf", ".txt", ".md", ".docx", ".xlsx"];

const CRAWL_MAX_URLS = Math.max(
  1,
  parseInt(process.env.CORTEX_CRAWL_MAX_URLS || "50", 10) || 50
);
const CRAWL_PAGE_TIMEOUT_MS = 15_000;
const CRAWL_MAX_TOTAL_CHARS = 1_500_000;

export function managementConfigured(): boolean {
  return !!(getCortexManagementKey() && getCortexUrl());
}

function call(path: string, init: RequestInit = {}): Promise<Response> {
  const key = getCortexManagementKey() || "";
  return fetch(`${getCortexUrl()}${path}`, {
    ...init,
    headers: { "X-API-Key": key, ...(init.headers || {}) },
  });
}

function sanitizeFilename(raw: string): string {
  return raw
    .replace(/\\/g, "/")
    .split("/")
    .pop()!
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "submission.txt";
}

/** Kept for callers that expect a collection id; v2 prefixes logical source paths. */
export async function resolveCollectiveId(): Promise<string> {
  return COLLECTIVE_NAME;
}

async function pollIngestJob(jobId: string): Promise<{
  evidenceCount: number;
  processedFiles: number;
}> {
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const res = await call(`/v1/ingest/status?jobId=${encodeURIComponent(jobId)}`);
    if (!res.ok) continue;
    const data = (await res.json()) as {
      job?: {
        status?: string;
        evidenceCount?: number;
        processedFiles?: number;
        errors?: unknown[];
      };
      status?: string;
      evidenceCount?: number;
      processedFiles?: number;
      errors?: unknown[];
    };
    const job = data.job ?? data;
    if (job.status === "completed") {
      return {
        evidenceCount: job.evidenceCount ?? 0,
        processedFiles: job.processedFiles ?? 0,
      };
    }
    if (job.status === "failed" || job.status === "cancelled") {
      throw new Error(
        `Cortex ingest ${job.status}: ${JSON.stringify(job.errors ?? []).slice(0, 200)}`
      );
    }
  }
  // Still processing asynchronously on Cortex — return cleanly
  return { evidenceCount: 0, processedFiles: 0 };
}

/** Fire-and-forget targeted Tier D enrichment for one newly ingested sourceUri. */
function triggerScopedEnrich(sourceUri: string): void {
  call("/v1/enrich", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sourceUri }),
  }).catch((err) => {
    console.warn("[cortex-management] background enrich trigger failed:", err);
  });
}

/**
 * Upload an approved document into Cortex v2 under `Collective/<filename>`.
 * Uses Cortex v2's zero-dep built-in parser (PDF, DOCX, MD, TXT, CSV, etc.),
 * structural chunker (`chunk: true`), 2048-d embedding, and triggers scoped
 * Tier D enrichment in the background.
 */
export async function uploadToCollective(params: {
  bytes: ArrayBuffer;
  filename: string;
  contentType: string;
  submittedBy: string;
}): Promise<string> {
  if (params.bytes.byteLength > MAX_SUBMISSION_BYTES) {
    throw new Error(
      `File exceeds the ${Math.round(MAX_SUBMISSION_BYTES / 1024 / 1024)} MB upload limit.`
    );
  }

  const safe = sanitizeFilename(params.filename);
  const stamp = Date.now().toString(36);
  const logicalName = `${COLLECTIVE_NAME}/${stamp}--${safe}`;
  const isPlainText = /\.(md|markdown|txt)$/i.test(safe);

  let fileEntry: { name: string; text?: string; contentBase64?: string };
  if (isPlainText) {
    const rawText = new TextDecoder("utf-8", { fatal: false }).decode(params.bytes).trim();
    const header = [
      `# ${safe}`,
      "",
      `> Collection: ${COLLECTIVE_NAME}`,
      `> Source: community:${params.submittedBy.toLowerCase()}`,
      `> Uploaded: ${new Date().toISOString()}`,
      "",
      "---",
      "",
    ].join("\n");
    fileEntry = { name: logicalName, text: `${header}${rawText}` };
  } else {
    fileEntry = {
      name: logicalName,
      contentBase64: Buffer.from(params.bytes).toString("base64"),
    };
  }

  const res = await call("/v1/ingest/batch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chunk: true,
      files: [fileEntry],
    }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `Cortex ingest failed (${res.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`
    );
  }

  const data = (await res.json()) as { jobId?: string };
  if (!data.jobId) throw new Error("Cortex ingest returned no jobId");

  await pollIngestJob(data.jobId);
  const sourceUri = `upload://${logicalName}`;
  triggerScopedEnrich(sourceUri);
  return sourceUri;
}

/** True for a well-formed http(s) URL. */
export function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function isPrivateIp(ip: string): boolean {
  const lower = ip.toLowerCase().replace(/^::ffff:/, "");
  if (lower === "::1" || lower === "::" || lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) {
    return true;
  }
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(lower);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  const u = new URL(rawUrl);
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("Only http(s) URLs are allowed");
  }
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Private or loopback hosts are not allowed");
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new Error("Private IP addresses are not allowed");
    return u;
  }
  const records = await lookup(host, { all: true });
  if (records.length === 0 || records.some((r) => isPrivateIp(r.address))) {
    throw new Error("URL resolves to a private or unreachable address");
  }
  return u;
}

function htmlToMarkdown(html: string): { title: string; text: string; links: string[] } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = (titleMatch?.[1] ?? "").replace(/\s+/g, " ").trim();

  // Extract raw hrefs before stripping tags
  const links: string[] = [];
  const hrefRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;
  let m: RegExpExecArray | null;
  while ((m = hrefRe.exec(html)) !== null) {
    const href = (m[1] || m[2] || m[3] || "").trim();
    if (href && !href.startsWith("#") && !/^(mailto:|tel:|javascript:)/i.test(href)) {
      links.push(href);
    }
  }

  const cleaned = html
    .replace(/<(script|style|noscript|svg|nav|footer|iframe)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(h[1-6])[^>]*>([\s\S]*?)<\/\1>/gi, (_, tag, inner) => {
      const level = Number(tag.slice(1)) || 2;
      return `\n\n${"#".repeat(Math.min(6, level))} ${inner.replace(/<[^>]+>/g, " ").trim()}\n\n`;
    })
    .replace(/<(p|div|section|article|li|br|tr)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title, text: cleaned, links };
}

async function fetchPageContent(rawUrl: string): Promise<{
  url: string;
  title: string;
  text: string;
  links: string[];
} | null> {
  const safeUrl = await assertSafePublicUrl(rawUrl);
  const res = await fetch(safeUrl.toString(), {
    headers: {
      "User-Agent": "MOCA-Library-Crawler/2.0 (+https://museumofcryptoart.com)",
      Accept: "text/html, text/plain, text/markdown;q=0.9, */*;q=0.1",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(CRAWL_PAGE_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (!ct.includes("text/") && !ct.includes("html") && !ct.includes("xml") && !ct.includes("json")) {
    return null;
  }
  const raw = (await res.text()).slice(0, 500_000);
  if (ct.includes("html")) {
    const parsed = htmlToMarkdown(raw);
    const resolvedLinks: string[] = [];
    for (const href of parsed.links) {
      try {
        const abs = new URL(href, res.url || safeUrl.toString());
        abs.hash = "";
        if (abs.protocol === "http:" || abs.protocol === "https:") {
          resolvedLinks.push(abs.toString());
        }
      } catch {
        // ignore invalid href
      }
    }
    return {
      url: res.url || safeUrl.toString(),
      title: parsed.title,
      text: parsed.text,
      links: resolvedLinks,
    };
  }
  return { url: res.url || safeUrl.toString(), title: safeUrl.pathname, text: raw.trim(), links: [] };
}

/** How much of a submitted URL to ingest. */
export type CrawlMode = "site" | "page";

/**
 * Ingest a submitted URL into MOCA's Cortex v2 Collective library.
 * - `"page"` mode: fetches & extracts ONLY the submitted URL.
 * - `"site"` mode: fetches the submitted URL + same-host linked pages (up to
 *   `CRAWL_MAX_URLS`), combines them into a structured Markdown document,
 *   ingests via `POST /v1/ingest/batch` (`chunk: true`), and triggers targeted
 *   Tier D enrichment on Venice.
 */
export async function crawlIntoCollective(params: {
  url: string;
  submittedBy?: string;
  mode?: CrawlMode;
}): Promise<{ taskId: string; acceptedUrls: number; discovered: number }> {
  if (!isHttpUrl(params.url)) {
    throw new Error("Submission is not a valid http(s) URL");
  }
  const mode: CrawlMode = params.mode ?? "site";
  const rootUrl = await assertSafePublicUrl(params.url);

  const rootPage = await fetchPageContent(rootUrl.toString());
  if (!rootPage || rootPage.text.length < 20) {
    throw new Error("Could not extract readable text from the submitted URL.");
  }

  const pages: Array<{ url: string; title: string; text: string }> = [
    { url: rootPage.url, title: rootPage.title, text: rootPage.text },
  ];
  let discovered = 0;

  if (mode === "site") {
    const seen = new Set<string>([rootUrl.toString(), rootPage.url]);
    const candidates: string[] = [];
    for (const link of rootPage.links) {
      try {
        const u = new URL(link);
        if (
          u.hostname === rootUrl.hostname &&
          !seen.has(u.toString()) &&
          !/\.(png|jpe?g|gif|webp|svg|ico|pdf|zip|mp4|mp3|woff2?|css|js)$/i.test(u.pathname)
        ) {
          seen.add(u.toString());
          candidates.push(u.toString());
        }
      } catch {
        // ignore
      }
    }
    discovered = candidates.length;
    const toFetch = candidates.slice(0, Math.max(0, CRAWL_MAX_URLS - 1));
    let totalChars = rootPage.text.length;

    const CONCURRENCY = 4;
    for (let i = 0; i < toFetch.length && totalChars < CRAWL_MAX_TOTAL_CHARS; i += CONCURRENCY) {
      const batch = toFetch.slice(i, i + CONCURRENCY);
      const settled = await Promise.allSettled(batch.map((u) => fetchPageContent(u)));
      for (const r of settled) {
        if (r.status === "fulfilled" && r.value && r.value.text.length >= 40) {
          pages.push({ url: r.value.url, title: r.value.title, text: r.value.text });
          totalChars += r.value.text.length;
          if (totalChars >= CRAWL_MAX_TOTAL_CHARS) break;
        }
      }
    }
  }

  const hostSlug = sanitizeFilename(rootUrl.hostname);
  const stamp = Date.now().toString(36);
  const logicalName = `${COLLECTIVE_NAME}/${hostSlug}--${stamp}.md`;

  const sections = pages.map(
    (p) => `## ${p.title || p.url}\n\n> URL: ${p.url}\n\n${p.text}`
  );
  const fullMarkdown = [
    `# ${rootPage.title || rootUrl.hostname}`,
    "",
    `> Collection: ${COLLECTIVE_NAME}`,
    `> Source: crawl:${rootUrl.hostname}${params.submittedBy ? ` community:${params.submittedBy.toLowerCase()}` : ""}`,
    `> URL: ${rootUrl.toString()}`,
    `> Pages: ${pages.length}`,
    `> Extracted: ${new Date().toISOString().slice(0, 10)}`,
    "",
    "---",
    "",
    sections.join("\n\n---\n\n"),
  ].join("\n");

  const res = await call("/v1/ingest/batch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chunk: true,
      files: [{ name: logicalName, text: fullMarkdown }],
    }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `Cortex web ingest failed (${res.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`
    );
  }

  const data = (await res.json()) as { jobId?: string };
  if (!data.jobId) throw new Error("Cortex web ingest returned no jobId");

  await pollIngestJob(data.jobId);
  triggerScopedEnrich(`upload://${logicalName}`);
  return { taskId: data.jobId, acceptedUrls: pages.length, discovered };
}
