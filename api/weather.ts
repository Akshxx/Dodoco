import type { VercelRequest, VercelResponse } from '@vercel/node';
import { checkRateLimit, getClientIp, setSecurityHeaders } from './_utils.js';

const RATE_LIMIT_MAX = 30;
const RATE_LIMIT_WINDOW_MS = 60_000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;

interface WeatherPayload {
  windSpeed: number;
  windDeg: number;
  temperature: number;
  humidity: number;
}

const cache = new Map<string, { data: WeatherPayload; expiresAt: number }>();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setSecurityHeaders(res);

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const apiKey = process.env.OPENWEATHER_API_KEY?.trim();
  if (!apiKey) {
    return res.status(503).json({ error: 'Weather service is not configured' });
  }

  const rawLat = Array.isArray(req.query.lat) ? req.query.lat[0] : req.query.lat;
  const rawLon = Array.isArray(req.query.lon) ? req.query.lon[0] : req.query.lon;
  const lat = Number(rawLat);
  const lon = Number(rawLon);

  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
    return res.status(400).json({ error: 'Invalid lat/lon parameters' });
  }

  const ip = getClientIp(req);
  const rl = checkRateLimit(`weather:${ip}`, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    return res.status(429).json({ error: 'Too many requests' });
  }

  const cacheKey = `${lat.toFixed(1)},${lon.toFixed(1)}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    res.setHeader('Cache-Control', 's-maxage=600, stale-while-revalidate=600');
    return res.status(200).json(cached.data);
  }

  try {
    const upstream = await fetch(
      `https://api.openweathermap.org/data/2.5/weather?lat=${lat}&lon=${lon}&appid=${encodeURIComponent(apiKey)}&units=metric`,
      { signal: AbortSignal.timeout(6_000) }
    );

    if (!upstream.ok) {
      return res.status(502).json({ error: 'Upstream weather request failed' });
    }

    const raw = (await upstream.json()) as {
      wind?: { speed?: number; deg?: number };
      main?: { temp?: number; humidity?: number };
    };

    const data: WeatherPayload = {
      windSpeed: raw.wind?.speed ?? 5,
      windDeg: raw.wind?.deg ?? 45,
      temperature: raw.main?.temp ?? 32,
      humidity: raw.main?.humidity ?? 35,
    };

    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey) cache.delete(oldestKey);
    }
    cache.set(cacheKey, { data, expiresAt: Date.now() + CACHE_TTL_MS });

    res.setHeader('Cache-Control', 's-maxage=600, stale-while-revalidate=600');
    return res.status(200).json(data);
  } catch {
    return res.status(504).json({ error: 'Weather lookup timed out' });
  }
}
