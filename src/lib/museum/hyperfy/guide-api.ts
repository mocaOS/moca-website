/**
 * Canonical public MOCA API origin and the browser guide's default base URL.
 *
 * `NEXT_PUBLIC_GUIDE_API_URL` is optional and inlined at build time for custom
 * guide servers (set it as a Docker build arg / build env). Empty or unset
 * falls back to the canonical museum API.
 */
export const CANONICAL_MOCA_API_URL = "https://api.museumofcryptoart.com";

export const DEFAULT_GUIDE_API =
  (process.env.NEXT_PUBLIC_GUIDE_API_URL || "").trim().replace(/\/+$/, "") ||
  CANONICAL_MOCA_API_URL;
