import type { IUCNResult, IUCNStatus } from './apiTypes';

// Module-level cache to avoid re-fetching within a session
const cache = new Map<string, IUCNResult>();

const VALID_STATUSES = new Set<IUCNStatus>(['CR', 'EN', 'VU', 'NT', 'LC']);

/**
 * Look up IUCN Red List status for a scientific name via the server-side
 * /api/iucn endpoint. The IUCN_TOKEN is kept exclusively on the server.
 * Returns null if not found or API unavailable.
 */
export async function lookupIUCNStatus(scientificName: string): Promise<IUCNResult | null> {
  const trimmed = scientificName.trim();
  if (!trimmed) return null;

  const key = trimmed.toLowerCase();
  if (cache.has(key)) return cache.get(key)!;

  try {
    const res = await fetch(`/api/iucn?name=${encodeURIComponent(trimmed)}`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;

    const json = (await res.json()) as { status?: string; population?: string };
    const status = VALID_STATUSES.has(json.status as IUCNStatus)
      ? (json.status as IUCNStatus)
      : 'LC';
    const population = typeof json.population === 'string' ? json.population : 'Unknown';

    const iucnResult: IUCNResult = { status, population };
    cache.set(key, iucnResult);
    return iucnResult;
  } catch {
    return null;
  }
}
