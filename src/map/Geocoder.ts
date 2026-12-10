export interface PlaceSearchResult {
  displayName: string;
  shortName: string;
  lat: number;
  lon: number;
  type: string;
}

const CURATED_PLACES: PlaceSearchResult[] = [
  {
    displayName: 'Galata Tower, Beyoğlu, Istanbul, Turkey',
    shortName: 'Galata Tower, Istanbul',
    lat: 41.0256,
    lon: 28.9741,
    type: 'landmark',
  },
  {
    displayName: 'Lombard Street, Russian Hill, San Francisco, CA, USA',
    shortName: 'Lombard Street, San Francisco',
    lat: 37.8021,
    lon: -122.4187,
    type: 'street',
  },
  {
    displayName: 'Monte Carlo Harbor, Monaco',
    shortName: 'Monte Carlo, Monaco',
    lat: 43.7384,
    lon: 7.4246,
    type: 'harbor',
  },
  {
    displayName: 'Shibuya Crossing, Tokyo, Japan',
    shortName: 'Shibuya Crossing, Tokyo',
    lat: 35.6595,
    lon: 139.7004,
    type: 'district',
  },
  {
    displayName: 'Zermatt, Valais, Switzerland',
    shortName: 'Zermatt, Swiss Alps',
    lat: 46.0207,
    lon: 7.7491,
    type: 'alpine',
  },
  {
    displayName: 'Central Park South, Manhattan, New York, USA',
    shortName: 'Central Park South, NYC',
    lat: 40.7654,
    lon: -73.9765,
    type: 'city',
  },
];

/**
 * Parses raw geographic coordinates in any common format:
 * - Decimal degrees: `41.0082, 28.9784`, `41.0082 28.9784`, `41.0082° N, 28.9784° E`, `(36.87, 28.26)`
 * - DMS: `41°00'29.5"N 28°58'42.2"E`
 * - Google Maps URLs containing `@lat,lon` or `!3dlat!4dlon`
 */
export function parseCoordinates(input: string): { lat: number; lon: number } | null {
  const s = input.trim();
  if (!s) return null;

  const validate = (lat: number, lon: number): { lat: number; lon: number } | null => {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
    return { lat, lon };
  };

  // 1. Google Maps URL patterns: `@lat,lon` or `!3dlat!4dlon`
  const gmBang = s.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
  if (gmBang) return validate(parseFloat(gmBang[1]), parseFloat(gmBang[2]));
  const gmAt = s.match(/@(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/);
  if (gmAt) return validate(parseFloat(gmAt[1]), parseFloat(gmAt[2]));

  // 2. Degrees / Minutes / Seconds (DMS): e.g. 41°00'29.5"N 28°58'42.2"E
  const dmsRegex =
    /^\s*([NS])?\s*(\d{1,2})\s*[°d]\s*(\d{1,2})\s*['′m]\s*(\d{1,2}(?:\.\d+)?)\s*(?:["″s])?\s*([NS])?\s*[,;\s]+\s*([EW])?\s*(\d{1,3})\s*[°d]\s*(\d{1,2})\s*['′m]\s*(\d{1,2}(?:\.\d+)?)\s*(?:["″s])?\s*([EW])?\s*$/i;
  const dms = s.match(dmsRegex);
  if (dms) {
    const latHemi = (dms[1] || dms[5] || '').toUpperCase();
    const lonHemi = (dms[6] || dms[10] || '').toUpperCase();
    let lat = parseFloat(dms[2]) + parseFloat(dms[3]) / 60 + parseFloat(dms[4]) / 3600;
    let lon = parseFloat(dms[7]) + parseFloat(dms[8]) / 60 + parseFloat(dms[9]) / 3600;
    if (latHemi === 'S') lat = -lat;
    if (lonHemi === 'W') lon = -lon;
    return validate(lat, lon);
  }

  // 3. Decimal degrees (optional parentheses, °, and N/S/E/W compass letters)
  const cleaned = s.replace(/^[(\[]\s*/, '').replace(/\s*[)\]]$/, '');
  const decRegex =
    /^([NS])?\s*([+-]?\d{1,2}(?:\.\d+)?)\s*°?\s*([NS])?\s*(?:[,;/]|\s+)\s*([EW])?\s*([+-]?\d{1,3}(?:\.\d+)?)\s*°?\s*([EW])?$/i;
  const dec = cleaned.match(decRegex);
  if (dec) {
    const latHemi = (dec[1] || dec[3] || '').toUpperCase();
    const lonHemi = (dec[4] || dec[6] || '').toUpperCase();
    let lat = parseFloat(dec[2]);
    let lon = parseFloat(dec[5]);
    if (latHemi === 'S' && lat > 0) lat = -lat;
    if (latHemi === 'N' && lat < 0) lat = -lat;
    if (lonHemi === 'W' && lon > 0) lon = -lon;
    if (lonHemi === 'E' && lon < 0) lon = -lon;
    return validate(lat, lon);
  }

  return null;
}

export async function searchPlaces(query: string, signal?: AbortSignal): Promise<PlaceSearchResult[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return CURATED_PLACES.slice(0, 5);

  // Instant direct coordinate recognition (no Nominatim round-trip needed)
  const coords = parseCoordinates(trimmed);
  if (coords) {
    const label = `${coords.lat.toFixed(5)}, ${coords.lon.toFixed(5)}`;
    return [
      {
        displayName: `Go to coordinates: ${label}`,
        shortName: label,
        lat: coords.lat,
        lon: coords.lon,
        type: 'coords',
      },
    ];
  }

  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&q=${encodeURIComponent(trimmed)}`;
  try {
    const res = await fetch(url, {
      signal,
      headers: {
        Accept: 'application/json',
      },
    });
    if (!res.ok) throw new Error(`Nominatim ${res.status}`);
    const data = (await res.json()) as Array<{
      display_name: string;
      lat: string;
      lon: string;
      type?: string;
      class?: string;
    }>;

    if (!Array.isArray(data) || data.length === 0) {
      return filterCurated(trimmed);
    }

    return data.map((item) => {
      const parts = item.display_name.split(',').map((s) => s.trim());
      return {
        displayName: item.display_name,
        shortName: parts.slice(0, 2).join(', '),
        lat: parseFloat(item.lat),
        lon: parseFloat(item.lon),
        type: item.type || item.class || 'place',
      };
    });
  } catch {
    return filterCurated(trimmed);
  }
}

function filterCurated(query: string): PlaceSearchResult[] {
  const q = query.toLowerCase();
  const hits = CURATED_PLACES.filter((p) => p.displayName.toLowerCase().includes(q));
  return hits.length > 0 ? hits : CURATED_PLACES.slice(0, 4);
}
