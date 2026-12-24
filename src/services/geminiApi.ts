import type { FireEvent, Species } from '@/services/apiTypes';
import type { WeatherData } from '@/services/weatherApi';

/**
 * Requests a 4-sentence fire intelligence analysis from the server-side
 * /api/gemini endpoint. The Gemini API key is kept strictly on the server.
 * Falls back to fire.aiSummary if the endpoint is unavailable or fails.
 */
export async function generateFireAnalysis(
  fire: FireEvent,
  species: Species[],
  weather: WeatherData | null
): Promise<string> {
  try {
    const response = await fetch('/api/gemini', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fire: {
          name: fire.name,
          country: fire.country,
          countryFlag: fire.countryFlag,
          biome: fire.biome,
          intensity: fire.intensity,
          frp: fire.frp,
          areaBurned: fire.areaBurned,
          duration: fire.duration,
          carbonReleased: fire.carbonReleased,
          recoveryYears: fire.recoveryYears,
          biodiversityScore: fire.biodiversityScore,
          trend: fire.trend,
          trendPercent: fire.trendPercent,
          coordinates: fire.coordinates,
        },
        species: species.slice(0, 30).map((s) => ({
          commonName: s.commonName,
          iucnStatus: s.iucnStatus,
          isEndemic: s.isEndemic,
        })),
        weather: weather
          ? {
              windSpeed: weather.windSpeed,
              windDeg: weather.windDeg,
              temperature: weather.temperature,
              humidity: weather.humidity,
            }
          : null,
      }),
      signal: AbortSignal.timeout(20_000),
    });

    if (!response.ok) {
      throw new Error(`AI analysis endpoint error: ${response.status}`);
    }

    const data = (await response.json()) as { analysis?: string };
    const text = data.analysis?.trim();
    if (!text) throw new Error('Empty AI analysis response');
    return text;
  } catch (err) {
    console.warn('[geminiApi] Falling back to existing aiSummary:', err);
    return fire.aiSummary;
  }
}
