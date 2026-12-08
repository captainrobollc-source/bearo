// Weather tools for Clara, using the free Open-Meteo APIs (https://open-meteo.com). No key needed.

const WEATHER = {
  0: 'clear', 1: 'mostly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'freezing fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 56: 'freezing drizzle', 57: 'freezing drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'freezing rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains', 80: 'light showers', 81: 'showers',
  82: 'heavy showers', 85: 'snow showers', 86: 'heavy snow showers', 95: 'thunderstorms', 96: 'thunderstorms with hail',
  99: 'thunderstorms with hail',
};

async function getJson(url, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Open-Meteo answered ${res.status}. Try again in a minute.`);
  return res.json();
}

/** "Austin, Texas" → the best match for Austin in Texas. */
async function findPlace(query, signal) {
  const [name, ...rest] = String(query).split(',').map((s) => s.trim()).filter(Boolean);
  if (!name) throw new Error('Give a city name.');
  const hint = rest.join(' ').toLowerCase();
  const data = await getJson(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=10&language=en&format=json`, signal);
  const places = data.results ?? [];
  if (!places.length) throw new Error(`No place called "${name}" was found. Check the spelling or add the country.`);
  const fits = (p) => [p.admin1, p.country, p.country_code].some((v) => v && (v.toLowerCase() === hint || v.toLowerCase().startsWith(hint)));
  return (hint && places.find(fits)) || places[0];
}

export async function get_forecast(args, clara) {
  const days = Math.min(7, Math.max(1, Math.round(Number(args.days) || 3)));
  const units = args.units === 'celsius' ? 'celsius' : 'fahrenheit';
  const deg = units === 'celsius' ? '°C' : '°F';
  clara.progress(`Finding ${args.city}`);
  const place = await findPlace(args.city, clara.signal);
  const where = [place.name, place.admin1, place.country].filter(Boolean).join(', ');

  clara.progress(`Getting the forecast for ${place.name}`);
  const q = new URLSearchParams({
    latitude: String(place.latitude),
    longitude: String(place.longitude),
    current: 'temperature_2m,apparent_temperature,weather_code,wind_speed_10m,relative_humidity_2m',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max',
    temperature_unit: units,
    wind_speed_unit: 'mph',
    timezone: 'auto',
    forecast_days: String(days),
  });
  const w = await getJson(`https://api.open-meteo.com/v1/forecast?${q}`, clara.signal);

  const c = w.current;
  const now = `Now in ${where}: ${Math.round(c.temperature_2m)}${deg} (feels like ${Math.round(c.apparent_temperature)}${deg}), ${WEATHER[c.weather_code] ?? 'unknown'}, wind ${Math.round(c.wind_speed_10m)} mph, humidity ${c.relative_humidity_2m}%.`;
  const d = w.daily;
  const lines = d.time.map((date, i) => {
    const day = new Date(`${date}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
    return `- ${day}: ${WEATHER[d.weather_code[i]] ?? 'unknown'}, high ${Math.round(d.temperature_2m_max[i])}${deg}, low ${Math.round(d.temperature_2m_min[i])}${deg}, ${d.precipitation_probability_max[i] ?? 0}% chance of rain`;
  });

  return {
    text: `${now}\n\nForecast (local time zone ${w.timezone}):\n${lines.join('\n')}`,
    summary: `${Math.round(c.temperature_2m)}${deg} in ${place.name}`,
  };
}

/** The Test button in Clara → Plugins. */
export async function check(args, clara) {
  const r = await get_forecast({ city: 'London, United Kingdom', days: 1 }, clara);
  return `Open-Meteo is reachable. ${r.summary}.`;
}
