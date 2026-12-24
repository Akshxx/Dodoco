import type { VercelRequest, VercelResponse } from '@vercel/node';
import { checkRateLimit, getClientIp, setSecurityHeaders } from './_utils.js';

const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 60_000;
const CACHE_TTL_MS = 5 * 60 * 1000;

const DATASETS = [
  'VIIRS_SNPP_NRT/world/2',
  'VIIRS_NOAA20_NRT/world/2',
  'MODIS_NRT/world/2',
  'VIIRS_SNPP_NRT/world/1',
  'MODIS_NRT/world/1',
];

let cachedCsv: { body: string; source: string; records: number; expiresAt: number } | null = null;

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setSecurityHeaders(res);

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const key = process.env.FIRMS_MAP_KEY?.trim();
  if (!key) {
    return res.status(503).json({ error: 'NASA FIRMS service is not configured' });
  }

  const ip = getClientIp(req);
  const rl = checkRateLimit(`firms:${ip}`, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    return res.status(429).json({ error: 'Too many requests. Please try again shortly.' });
  }

  if (cachedCsv && cachedCsv.expiresAt > Date.now()) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('X-FIRMS-Records', String(cachedCsv.records));
    res.setHeader('X-FIRMS-Source', cachedCsv.source);
    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
    return res.status(200).send(cachedCsv.body);
  }

  for (const dataset of DATASETS) {
    try {
      const upstream = await fetch(
        `https://firms.modaps.eosdis.nasa.gov/api/area/csv/${encodeURIComponent(key)}/${dataset}`,
        {
          headers: {
            'User-Agent': 'Dodoco/1.0',
            Accept: 'text/csv,text/plain,*/*',
          },
          redirect: 'manual',
          signal: AbortSignal.timeout(25_000),
        }
      );

      if (!upstream.ok) continue;

      const body = await upstream.text();
      if (body.trim().startsWith('<')) continue;

      const lines = body
        .trim()
        .split('\n')
        .filter((line) => line.trim());
      const records = lines.length - 1;
      if (records <= 0) continue;

      cachedCsv = { body, source: dataset, records, expiresAt: Date.now() + CACHE_TTL_MS };

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('X-FIRMS-Records', String(records));
      res.setHeader('X-FIRMS-Source', dataset);
      res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
      return res.status(200).send(body);
    } catch {
      continue;
    }
  }

  return res.status(503).json({
    error: 'Unable to retrieve live wildfire data from NASA FIRMS at this time.',
  });
}
