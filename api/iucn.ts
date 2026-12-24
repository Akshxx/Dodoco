import type { VercelRequest, VercelResponse } from '@vercel/node';
import { checkRateLimit, getClientIp, setSecurityHeaders } from './_utils.js';

const RATE_LIMIT_MAX = 60;
const RATE_LIMIT_WINDOW_MS = 60_000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 1000;
const SCIENTIFIC_NAME_RE = /^[A-Za-z][A-Za-z\s.\-']{1,118}$/;

type IUCNStatus = 'CR' | 'EN' | 'VU' | 'NT' | 'LC';

const IUCN_STATUS_MAP: Record<string, IUCNStatus> = {
  'Critically Endangered': 'CR',
  Endangered: 'EN',
  Vulnerable: 'VU',
  'Near Threatened': 'NT',
  'Least Concern': 'LC',
  'Data Deficient': 'LC',
  'Extinct in the Wild': 'CR',
};

const cache = new Map<string, { status: IUCNStatus; population: string; expiresAt: number }>();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setSecurityHeaders(res);

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const token = process.env.IUCN_TOKEN?.trim();
  if (!token) {
    return res.status(503).json({ error: 'IUCN lookup service is not configured' });
  }

  const rawName = Array.isArray(req.query.name) ? req.query.name[0] : req.query.name;
  const scientificName = typeof rawName === 'string' ? rawName.trim() : '';
  if (!SCIENTIFIC_NAME_RE.test(scientificName)) {
    return res.status(400).json({ error: 'Invalid species name parameter' });
  }

  const ip = getClientIp(req);
  const rl = checkRateLimit(`iucn:${ip}`, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    return res.status(429).json({ error: 'Too many requests' });
  }

  const cacheKey = scientificName.toLowerCase();
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=86400');
    return res.status(200).json({ status: cached.status, population: cached.population });
  }

  try {
    const upstream = await fetch(
      `https://apiv3.iucnredlist.org/api/v3/species/${encodeURIComponent(scientificName)}?token=${encodeURIComponent(token)}`,
      { signal: AbortSignal.timeout(5_000) }
    );

    if (!upstream.ok) {
      return res.status(404).json({ error: 'Species record unavailable' });
    }

    const json = (await upstream.json()) as {
      result?: Array<{ category?: string; population_size?: number | string }>;
    };
    const result = json.result?.[0];
    if (!result) {
      return res.status(404).json({ error: 'Species not found' });
    }

    const status: IUCNStatus = IUCN_STATUS_MAP[result.category ?? ''] ?? 'LC';
    const population = result.population_size
      ? `~${Number(result.population_size).toLocaleString()}`
      : 'Unknown';

    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey) cache.delete(oldestKey);
    }
    cache.set(cacheKey, { status, population, expiresAt: Date.now() + CACHE_TTL_MS });

    res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=86400');
    return res.status(200).json({ status, population });
  } catch {
    return res.status(504).json({ error: 'IUCN lookup timed out' });
  }
}
