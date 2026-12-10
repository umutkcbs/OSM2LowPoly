/**
 * Rough left-hand-traffic lookup by coordinate. Boxes are coarse on purpose: they cover the
 * cities people actually load (London, Tokyo, Sydney, Mumbai, Bangkok, Cape Town, Nairobi...).
 * Everything else drives on the right.
 */
const LHT_BOXES: Array<[number, number, number, number]> = [
  // [minLat, maxLat, minLon, maxLon]
  [49.8, 60.95, -8.7, 1.9], // Great Britain & Northern Ireland
  [51.3, 55.45, -10.7, -5.9], // Ireland
  [24.0, 45.8, 122.9, 146.0], // Japan
  [-44.0, -10.0, 112.0, 154.5], // Australia
  [-47.5, -34.0, 166.0, 179.0], // New Zealand
  [5.5, 35.6, 60.8, 92.2], // Pakistan, India, Nepal, Bangladesh, Sri Lanka
  [5.6, 20.5, 97.3, 105.7], // Thailand
  [-11.0, 7.4, 95.0, 141.0], // Indonesia, Malaysia, Singapore, Brunei, Timor
  [22.1, 22.6, 113.5, 114.5], // Hong Kong & Macau
  [-35.0, -17.0, 11.5, 41.0], // Southern Africa
  [-11.8, 5.0, 29.0, 42.0], // Kenya, Tanzania, Uganda
  [34.5, 35.75, 32.2, 34.65], // Cyprus
  [35.78, 36.1, 14.15, 14.6], // Malta
];

export function isLeftHandTraffic(lat: number, lon: number): boolean {
  for (const [a, b, c, d] of LHT_BOXES) {
    if (lat >= a && lat <= b && lon >= c && lon <= d) return true;
  }
  return false;
}
