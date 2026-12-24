/**
 * vite-firms-plugin.mjs
 *
 * LOCAL DEVELOPMENT ONLY middleware that mirrors the production Vercel
 * Serverless Functions under api/*.ts so `npm run dev` can call:
 *   - GET  /api/firms-live
 *   - POST /api/gemini
 *   - GET  /api/iucn?name=...
 *   - GET  /api/weather?lat=...&lon=...
 *
 * Reads server-only env vars (NO `VITE_` prefix) via Vite's `loadEnv` strictly
 * inside Node.js. Secrets are never logged or sent to the browser bundle.
 */
import { loadEnv } from 'vite';

const GEMINI_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent';
const FIRMS_DATASETS = [
  'VIIRS_SNPP_NRT/world/2',
  'VIIRS_NOAA20_NRT/world/2',
  'MODIS_NRT/world/2',
  'VIIRS_SNPP_NRT/world/1',
  'MODIS_NRT/world/1',
];
const SCIENTIFIC_NAME_RE = /^[A-Za-z][A-Za-z\s.\-']{1,118}$/;
const VALID_INTENSITIES = new Set(['low', 'medium', 'high', 'extreme']);
const VALID_TRENDS = new Set(['up', 'down', 'stable']);
const VALID_IUCN = new Set(['CR', 'EN', 'VU', 'NT', 'LC']);
const IUCN_STATUS_MAP = {
  'Critically Endangered': 'CR',
  Endangered: 'EN',
  Vulnerable: 'VU',
  'Near Threatened': 'NT',
  'Least Concern': 'LC',
  'Data Deficient': 'LC',
  'Extinct in the Wild': 'CR',
};

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function sanitizeText(value, maxLen, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\r\n\t]+/g, ' ').replace(/[^\x20-\x7E\u00A0-\uFFFF]/g, '').trim();
  return cleaned.slice(0, maxLen) || fallback;
}

function sanitizeNumber(value, min, max, fallback) {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function readJsonBody(req, maxBytes = 16 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', () => reject(new Error('INVALID_JSON')));
  });
}

export function firmsProxyPlugin() {
  return {
    name: 'dodoco-api-dev-proxy',
    configureServer(server) {
      const env = loadEnv(server.config.mode || 'development', process.cwd(), '');
      const getEnv = (name) => (process.env[name] || env[name] || '').trim();

      let firmsCache = null;

      // GET /api/firms-live
      server.middlewares.use('/api/firms-live', async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });

        const key = getEnv('FIRMS_MAP_KEY');
        if (!key) return sendJson(res, 503, { error: 'FIRMS_MAP_KEY is not configured' });

        if (firmsCache && firmsCache.expiresAt > Date.now()) {
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'X-FIRMS-Records': String(firmsCache.records),
            'X-FIRMS-Source': firmsCache.source,
            'X-Content-Type-Options': 'nosniff',
          });
          return res.end(firmsCache.body);
        }

        for (const dataset of FIRMS_DATASETS) {
          try {
            const upstream = await fetch(
              `https://firms.modaps.eosdis.nasa.gov/api/area/csv/${encodeURIComponent(key)}/${dataset}`,
              {
                headers: { 'User-Agent': 'Dodoco/1.0', Accept: 'text/csv,text/plain,*/*' },
                redirect: 'manual',
                signal: AbortSignal.timeout(25_000),
              }
            );
            if (!upstream.ok) continue;

            const body = await upstream.text();
            if (body.trim().startsWith('<')) continue;

            const records = body.trim().split('\n').filter((l) => l.trim()).length - 1;
            if (records <= 0) continue;

            firmsCache = { body, source: dataset, records, expiresAt: Date.now() + 5 * 60_000 };
            console.info(`[api/firms-live] Returning ${records} records from ${dataset}`);
            res.writeHead(200, {
              'Content-Type': 'text/csv; charset=utf-8',
              'X-FIRMS-Records': String(records),
              'X-FIRMS-Source': dataset,
              'X-Content-Type-Options': 'nosniff',
            });
            return res.end(body);
          } catch {
            continue;
          }
        }

        return sendJson(res, 503, { error: 'Unable to retrieve live NASA FIRMS data' });
      });

      // POST /api/gemini
      server.middlewares.use('/api/gemini', async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });

        const apiKey = getEnv('GEMINI_API_KEY');
        if (!apiKey) return sendJson(res, 503, { error: 'GEMINI_API_KEY is not configured' });

        const contentType = String(req.headers['content-type'] || '');
        if (!contentType.toLowerCase().includes('application/json')) {
          return sendJson(res, 415, { error: 'Content-Type must be application/json' });
        }

        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400, {
            error: 'Invalid or oversized request payload',
          });
        }

        const fireRaw = body?.fire;
        if (!fireRaw || typeof fireRaw !== 'object' || !Array.isArray(fireRaw.coordinates) || fireRaw.coordinates.length !== 2) {
          return sendJson(res, 400, { error: 'Invalid fire payload' });
        }

        const lat = sanitizeNumber(fireRaw.coordinates[0], -90, 90, NaN);
        const lng = sanitizeNumber(fireRaw.coordinates[1], -180, 180, NaN);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
          return sendJson(res, 400, { error: 'Invalid fire coordinates' });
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

        const species = (Array.isArray(body.species) ? body.species.slice(0, 30) : [])
          .filter((s) => s && typeof s === 'object')
          .map((s) => {
            const st = sanitizeText(s.iucnStatus, 4, 'LC').toUpperCase();
            return {
              commonName: sanitizeText(s.commonName, 80, 'Unknown species'),
              iucnStatus: VALID_IUCN.has(st) ? st : 'LC',
              isEndemic: Boolean(s.isEndemic),
            };
          });

        const threatened = species.filter((s) => ['CR', 'EN', 'VU'].includes(s.iucnStatus));
        const endemics = species.filter((s) => s.isEndemic);

        let weatherSection = '- Weather data unavailable';
        if (body.weather && typeof body.weather === 'object') {
          const w = body.weather;
          const lines = [];
          const windSpeed = sanitizeNumber(w.windSpeed, 0, 200, NaN);
          const windDeg = sanitizeNumber(w.windDeg, 0, 360, NaN);
          const temperature = sanitizeNumber(w.temperature, -90, 70, NaN);
          const humidity = sanitizeNumber(w.humidity, 0, 100, NaN);
          if (Number.isFinite(windSpeed)) lines.push(`- Wind Speed: ${windSpeed} m/s (${(windSpeed * 3.6).toFixed(1)} km/h)`);
          if (Number.isFinite(windDeg)) lines.push(`- Wind Direction: ${windDeg}°`);
          if (Number.isFinite(temperature)) lines.push(`- Surface Temp: ${temperature}°C`);
          if (Number.isFinite(humidity)) lines.push(`- Humidity: ${humidity}%`);
          if (lines.length > 0) weatherSection = lines.join('\n');
        }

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
              generationConfig: { maxOutputTokens: 400, temperature: 0.65, topP: 0.9 },
            }),
            signal: AbortSignal.timeout(15_000),
          });
          if (!upstream.ok) return sendJson(res, 502, { error: 'Upstream AI analysis request failed' });

          const data = await upstream.json();
          const analysis = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
          if (!analysis) return sendJson(res, 502, { error: 'Empty AI analysis response' });

          return sendJson(res, 200, { analysis });
        } catch {
          return sendJson(res, 504, { error: 'AI analysis request timed out' });
        }
      });

      // GET /api/iucn?name=...
      server.middlewares.use('/api/iucn', async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });

        const token = getEnv('IUCN_TOKEN');
        if (!token) return sendJson(res, 503, { error: 'IUCN_TOKEN is not configured' });

        const url = new URL(req.url || '/', 'http://localhost');
        const name = (url.searchParams.get('name') || '').trim();
        if (!SCIENTIFIC_NAME_RE.test(name)) {
          return sendJson(res, 400, { error: 'Invalid species name' });
        }

        try {
          const upstream = await fetch(
            `https://apiv3.iucnredlist.org/api/v3/species/${encodeURIComponent(name)}?token=${encodeURIComponent(token)}`,
            { signal: AbortSignal.timeout(5_000) }
          );
          if (!upstream.ok) return sendJson(res, 404, { error: 'Species record unavailable' });

          const json = await upstream.json();
          const result = json?.result?.[0];
          if (!result) return sendJson(res, 404, { error: 'Species not found' });

          const status = IUCN_STATUS_MAP[result.category || ''] || 'LC';
          const population = result.population_size
            ? `~${Number(result.population_size).toLocaleString()}`
            : 'Unknown';

          return sendJson(res, 200, { status, population });
        } catch {
          return sendJson(res, 504, { error: 'IUCN lookup timed out' });
        }
      });

      // GET /api/weather?lat=...&lon=...
      server.middlewares.use('/api/weather', async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });

        const apiKey = getEnv('OPENWEATHER_API_KEY');
        if (!apiKey) return sendJson(res, 503, { error: 'OPENWEATHER_API_KEY is not configured' });

        const url = new URL(req.url || '/', 'http://localhost');
        const lat = Number(url.searchParams.get('lat'));
        const lon = Number(url.searchParams.get('lon'));
        if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
          return sendJson(res, 400, { error: 'Invalid lat/lon parameters' });
        }

        try {
          const upstream = await fetch(
            `https://api.openweathermap.org/data/2.5/weather?lat=${lat}&lon=${lon}&appid=${encodeURIComponent(apiKey)}&units=metric`,
            { signal: AbortSignal.timeout(6_000) }
          );
          if (!upstream.ok) return sendJson(res, 502, { error: 'Upstream weather request failed' });

          const raw = await upstream.json();
          return sendJson(res, 200, {
            windSpeed: raw?.wind?.speed ?? 5,
            windDeg: raw?.wind?.deg ?? 45,
            temperature: raw?.main?.temp ?? 32,
            humidity: raw?.main?.humidity ?? 35,
          });
        } catch {
          return sendJson(res, 504, { error: 'Weather lookup timed out' });
        }
      });
    },
  };
}
