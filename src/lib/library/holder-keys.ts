import "server-only";
import { getAddress } from "viem";
import { getCortexUrl, getCortexAdminKey } from "@/lib/cortex";
import { getHoldings } from "@/lib/web3/holdings";
import { isEligibleToSubmit } from "@/lib/web3/eligibility";

/**
 * Per-holder read-only Cortex v2 API keys ("Library API keys").
 *
 * Wallets that pass the holdings gate (≥100 $MOCA, or ≥1 Art DeCC0 / MOCA ROOM)
 * can mint one personal read-only key for MOCA's Cortex backend from the account
 * sidebar. Cortex v2's `/v1/keys` store IS the registry: every key is named
 * `moca-holder:0x<address>` (lowercase).
 */

export const HOLDER_KEY_PREFIX = "moca-holder:";

const ADDRESS_RE = /^0x[a-f0-9]{40}$/;

export function holderKeysConfigured(): boolean {
  return !!(getCortexAdminKey() && getCortexUrl());
}

function call(path: string, init: RequestInit = {}): Promise<Response> {
  const key = getCortexAdminKey() || "";
  return fetch(`${getCortexUrl()}${path}`, {
    ...init,
    headers: { "X-API-Key": key, ...(init.headers || {}) },
  });
}

// Cortex v2 `/v1/keys` record (camelCase, with snake_case fallbacks).
interface CortexKeyRow {
  id: string;
  name: string;
  keyPrefix?: string | null;
  key_prefix?: string | null;
  role?: string;
  isActive?: boolean;
  is_active?: boolean;
  lastUsedAt?: number | string | null;
  last_used_at?: number | string | null;
  createdAt?: number | string | null;
  created_at?: number | string | null;
}

export interface HolderKey {
  id: string;
  /** Lowercased wallet address the key was issued to. */
  address: string;
  /** Masked prefix for display, e.g. "cortex_ro_abc...". */
  keyPrefix: string | null;
  isActive: boolean;
  createdAt: string | null;
  lastUsedAt: string | null;
}

function toIsoDate(value: number | string | null | undefined): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return String(value);
}

function toHolderKey(row: CortexKeyRow): HolderKey | null {
  if (!row.name?.startsWith(HOLDER_KEY_PREFIX)) return null;
  const address = row.name.slice(HOLDER_KEY_PREFIX.length).toLowerCase();
  if (!ADDRESS_RE.test(address)) return null;
  const activeVal = row.isActive ?? row.is_active;
  return {
    id: row.id,
    address,
    keyPrefix: row.keyPrefix ?? row.key_prefix ?? null,
    isActive: activeVal !== false,
    createdAt: toIsoDate(row.createdAt ?? row.created_at),
    lastUsedAt: toIsoDate(row.lastUsedAt ?? row.last_used_at),
  };
}

/** Every holder key currently registered in Cortex v2 (including inactive/revoked). */
export async function listHolderKeys(): Promise<HolderKey[]> {
  const res = await call("/v1/keys?includeRevoked=true");
  if (!res.ok) {
    throw new Error(`Cortex key list failed (${res.status})`);
  }
  const json = (await res.json()) as CortexKeyRow[] | { keys?: CortexKeyRow[] };
  const rows = Array.isArray(json) ? json : (json.keys ?? []);
  return rows.map(toHolderKey).filter((k): k is HolderKey => k !== null);
}

/** The active (or most recent) key issued to one wallet, or null. */
export async function getHolderKey(address: string): Promise<HolderKey | null> {
  const addr = address.toLowerCase();
  const keys = (await listHolderKeys()).filter((k) => k.address === addr);
  return keys.find((k) => k.isActive) ?? keys[0] ?? null;
}

/**
 * Issue (or rotate) the read-only key for a wallet. Any existing keys for the
 * address are deleted first so the old secret stops working immediately, then a
 * fresh `read`-role key is minted via `POST /v1/keys`.
 */
export async function issueHolderKey(address: string): Promise<{
  key: string;
  holder: HolderKey;
}> {
  const addr = getAddress(address).toLowerCase();
  const name = `${HOLDER_KEY_PREFIX}${addr}`;

  const existing = (await listHolderKeys()).filter((k) => k.address === addr);
  for (const key of existing) {
    const res = await call(`/v1/keys/${encodeURIComponent(key.id)}`, {
      method: "DELETE",
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`Cortex key delete failed (${res.status})`);
    }
  }

  const created = await call("/v1/keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, role: "read" }),
  });
  if (!created.ok) {
    throw new Error(`Cortex key create failed (${created.status})`);
  }
  const payload = (await created.json()) as {
    key?: string;
    record?: CortexKeyRow;
  } & CortexKeyRow;
  const record = payload.record ?? payload;
  const holder = toHolderKey(record);
  if (!payload.key || !holder) {
    throw new Error("Cortex returned an unexpected key shape");
  }
  return { key: payload.key, holder };
}

async function setKeyActive(id: string, active: boolean): Promise<void> {
  const res = await call(`/v1/keys/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ isActive: active }),
  });
  if (!res.ok) {
    throw new Error(
      `Cortex key ${active ? "activate" : "revoke"} failed (${res.status})`
    );
  }
}

export interface RecheckSummary {
  checked: number;
  revoked: number;
  reactivated: number;
  unchanged: number;
  skipped: number;
}

/**
 * Holdings sweep behind the cron: walk every issued holder key, re-read the
 * wallet's on-chain holdings, and deactivate/reactivate keys via `PATCH /v1/keys/:id`.
 */
export async function recheckAllHolderKeys(): Promise<RecheckSummary> {
  const keys = await listHolderKeys();
  const summary: RecheckSummary = {
    checked: keys.length,
    revoked: 0,
    reactivated: 0,
    unchanged: 0,
    skipped: 0,
  };

  const CONCURRENCY = 3;
  for (let i = 0; i < keys.length; i += CONCURRENCY) {
    await Promise.all(
      keys.slice(i, i + CONCURRENCY).map(async (key) => {
        let eligible: boolean;
        try {
          eligible = isEligibleToSubmit(await getHoldings(key.address));
        } catch {
          summary.skipped += 1;
          return;
        }
        try {
          if (!eligible && key.isActive) {
            await setKeyActive(key.id, false);
            summary.revoked += 1;
            console.log(`[holder-keys] deactivated key for ${key.address} (below holdings gate)`);
          } else if (eligible && !key.isActive) {
            await setKeyActive(key.id, true);
            summary.reactivated += 1;
            console.log(`[holder-keys] reactivated key for ${key.address} (holdings restored)`);
          } else {
            summary.unchanged += 1;
          }
        } catch (err) {
          summary.skipped += 1;
          console.warn(
            `[holder-keys] could not update key for ${key.address}:`,
            err instanceof Error ? err.message : err
          );
        }
      })
    );
  }

  return summary;
}
