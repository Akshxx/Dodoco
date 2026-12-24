import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  checkRateLimit,
  getClientIp,
  InvalidJsonError,
  PayloadTooLargeError,
  readJsonBody,
  sanitizeNumber,
  sanitizeText,
  setSecurityHeaders,
} from './_utils.js';

const GEMINI_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent';
const MAX_BODY_BYTES = 16 * 1024;
const RATE_LIMIT_MAX = 10;
const RATE_LIMIT_WINDOW_MS = 60_000;
const VALID_INTENSITIES = new Set(['low', 'medium', 'high', 'extreme']);
const VALID_TRENDS = new Set(['up', 'down', 'stable']);
const VALID_IUCN = new Set(['CR', 'EN', 'VU', 'NT', 'LC']);

interface SanitizedSpecies {
  commonName: string;
  iucnStatus: string;
  isEndemic: boolean;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setSecurityHeaders(res);
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const contentType = String(req.headers['content-type'] ?? '');
  if (!contentType.toLowerCase().includes('application/json')) {
    return res.status(415).json({ error: 'Content-Type must be application/json' });
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return res.status(503).json({ error: 'AI analysis service is not configured' });
  }

  const ip = getClientIp(req);
  const rl = checkRateLimit(`gemini:${ip}`, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    return res.status(429).json({ error: 'Too many analysis requests. Please try again shortly.' });
  }

  let parsed: unknown;
  try {
    parsed = await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return res.status(413).json({ error: 'Request payload too large' });
    }
    if (err instanceof InvalidJsonError) {
      return res.status(400).json({ error: 'Invalid JSON payload' });
    }
    return res.status(400).json({ error: 'Malformed request body' });
  }

  if (!parsed || typeof parsed !== 'object') {
    return res.status(400).json({ error: 'Invalid request payload' });
  }

  const body = parsed as Record<string, unknown>;
  const fireRaw = body.fire as Record<string, unknown> | undefined;
  if (!fireRaw || typeof fireRaw !== 'object') {
    return res.status(400).json({ error: 'Missing fire data' });
  }

  const coordsRaw = Array.isArray(fireRaw.coordinates) ? fireRaw.coordinates : null;
  if (!coordsRaw || coordsRaw.length !== 2) {
    return res.status(400).json({ error: 'Invalid fire coordinates' });
  }

  const lat = sanitizeNumber(coordsRaw[0], -90, 90, NaN);
  const lng = sanitizeNumber(coordsRaw[1], -180, 180, NaN);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return res.status(400).json({ error: 'Invalid fire coordinates' });
  }

  const name = sanitizeText(fireRaw.name, 140, 'Active Fire');
  const country = sanitizeText(fireRaw.country, 80, 'Unknown');
  const countryFlag = sanitizeText(fireRaw.countryFlag, 16, '');
  const biome = sanitizeText(fireRaw.biome, 60, 'Unknown');
  const intensityRaw = sanitizeText(fireRaw.intensity, 16, 'medium').toLowerCase();
  const intensity = VALID_INTENSITIES.has(intensityRaw) ? intensityRaw : 'medium';
  const frp = sanitizeNumber(fireRaw.frp, 0, 1_000_000, 0);
  const areaBurned = sanitizeNumber(fireRaw.areaBurned, 0, 100_000_000, 0);
  const duration = sanitizeNumber(fireRaw.duration, 0, 10_000, 24);
  const carbonReleased = sanitizeNumber(fireRaw.carbonReleased, 0, 1_000_000_000, 0);
  const recoveryYears = sanitizeNumber(fireRaw.recoveryYears, 0, 500, 20);
  const biodiversityScore = sanitizeNumber(fireRaw.biodiversityScore, 0, 100, 0);
  const trendRaw = sanitizeText(fireRaw.trend, 16, 'stable').toLowerCase();
  const trend = VALID_TRENDS.has(trendRaw) ? trendRaw : 'stable';
  const trendPercent = sanitizeNumber(fireRaw.trendPercent, 0, 1000, 0);

  const speciesRaw = Array.isArray(body.species) ? body.species.slice(0, 30) : [];
  const species: SanitizedSpecies[] = speciesRaw
    .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object')
    .map((s) => {
      const statusRaw = sanitizeText(s.iucnStatus, 4, 'LC').toUpperCase();
      return {
        commonName: sanitizeText(s.commonName, 80, 'Unknown species'),
        iucnStatus: VALID_IUCN.has(statusRaw) ? statusRaw : 'LC',
        isEndemic: Boolean(s.isEndemic),
      };
    });

  const threatened = species.filter((s) => ['CR', 'EN', 'VU'].includes(s.iucnStatus));
  const endemics = species.filter((s) => s.isEndemic);

  let weatherSection = '- Weather data unavailable';
  if (body.weather && typeof body.weather === 'object') {
    const w = body.weather as Record<string, unknown>;
    const windSpeed = sanitizeNumber(w.windSpeed, 0, 200, NaN);
    const windDeg = sanitizeNumber(w.windDeg, 0, 360, NaN);
    const temperature = sanitizeNumber(w.temperature, -90, 70, NaN);
    const humidity = sanitizeNumber(w.humidity, 0, 100, NaN);

    const lines: string[] = [];
    if (Number.isFinite(windSpeed)) {
      lines.push(`- Wind Speed: ${windSpeed} m/s (${(windSpeed * 3.6).toFixed(1)} km/h)`);
    }
    if (Number.isFinite(windDeg)) {
      lines.push(`- Wind Direction: ${windDeg}°`);
    }
    if (Number.isFinite(temperature)) {
      lines.push(`- Surface Temp: ${temperature}°C`);
    }
    if (Number.isFinite(humidity)) {
      lines.push(`- Humidity: ${humidity}%`);
    }
    if (lines.length > 0) weatherSection = lines.join('\n');
  }

  // Build prompt exclusively on the server so clients cannot inject arbitrary prompts
  const prompt = `You are DODOCO, a professional wildfire intelligence platform. Generate a precise, data-driven fire analysis report paragraph (exactly 4 sentences) for this active fire event. Be technical, specific, and authoritative.

FIRE DATA:
- Name: ${name}
- Country: ${country} ${countryFlag}
- Biome: ${biome}
- Intensity: ${intensity.toUpperCase()}
- Fire Radiative Power (FRP): ${frp} MW
- Area Burned: ${areaBurned.toLocaleString()} hectares
- Active Duration: ${duration} hours
- Carbon Released: ${(carbonReleased / 1000).toFixed(1)}K tonnes
- Ecosystem Recovery: ~${recoveryYears} years
- Biodiversity Score: ${biodiversityScore}/100
- Trend: ${trend === 'up' ? `expanding +${trendPercent}%` : trend === 'down' ? `contracting -${trendPercent}%` : 'stable'} in last 24h
- Coordinates: ${lat.toFixed(4)}°N, ${lng.toFixed(4)}°E

SPECIES IMPACT:
- Total Species at Risk: ${species.length}
- Threatened Species (VU/EN/CR): ${threatened.length} — ${threatened.map((s) => `${s.commonName} (${s.iucnStatus})`).join(', ') || 'None detected'}
- Endemic Species: ${endemics.length} — ${endemics.map((s) => s.commonName).join(', ') || 'None'}

METEOROLOGICAL:
${weatherSection}

Generate exactly 4 sentences:
1. Current fire behavior and thermal intensity assessment
2. Ecological impact on biodiversity and habitat corridors
3. Meteorological factors influencing fire behavior and spread trajectory
4. Priority response recommendations with specific actionable steps

Output ONLY the 4-sentence paragraph, no headers or bullet points.`;

  try {
    const upstream = await fetch(`${GEMINI_ENDPOINT}?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          maxOutputTokens: 400,
          temperature: 0.65,
          topP: 0.9,
        },
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!upstream.ok) {
      return res.status(502).json({ error: 'Upstream AI analysis request failed' });
    }

    const data = (await upstream.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const analysis = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!analysis) {
      return res.status(502).json({ error: 'Empty AI analysis response' });
    }

    return res.status(200).json({ analysis });
  } catch {
    return res.status(504).json({ error: 'AI analysis request timed out or failed' });
  }
}
