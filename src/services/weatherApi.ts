export interface WeatherData {
  windSpeed: number;    // in m/s
  windDeg: number;      // in degrees
  temperature: number;  // in °C
  humidity: number;     // in %
}

const FALLBACK_WEATHER: WeatherData = {
  windSpeed: 5,
  windDeg: 45,
  temperature: 32,
  humidity: 35,
};

/**
 * Fetches weather data via the server-side /api/weather endpoint.
 * The OPENWEATHER_API_KEY is stored exclusively on the server.
 */
export const fetchWeatherForCoords = async (lat: number, lon: number): Promise<WeatherData> => {
  try {
    const response = await fetch(
      `/api/weather?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}`,
      { signal: AbortSignal.timeout(6_000) }
    );
    if (!response.ok) return FALLBACK_WEATHER;

    const data = (await response.json()) as Partial<WeatherData>;
    return {
      windSpeed: Number.isFinite(data.windSpeed) ? data.windSpeed! : FALLBACK_WEATHER.windSpeed,
      windDeg: Number.isFinite(data.windDeg) ? data.windDeg! : FALLBACK_WEATHER.windDeg,
      temperature: Number.isFinite(data.temperature) ? data.temperature! : FALLBACK_WEATHER.temperature,
      humidity: Number.isFinite(data.humidity) ? data.humidity! : FALLBACK_WEATHER.humidity,
    };
  } catch {
    return FALLBACK_WEATHER;
  }
};
