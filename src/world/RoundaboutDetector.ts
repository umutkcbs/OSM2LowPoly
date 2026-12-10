import { RoadSegmentData, Vec2 } from '../core/types';
import { polygonCentroid } from '../utils/math';

export interface DetectedRoundabout {
  cx: number;
  cz: number;
  meanRadius: number;
  roadWidth: number;
  innerRadius: number;
  outerRadius: number;
  roadIds: Set<string>;
}

/**
 * Detects both OSM-tagged roundabouts (`junction=roundabout`) AND untagged geometric
 * roundabouts (single closed circular road ways OR multi-segment circular road rings).
 */
export function detectAllRoundabouts(roads: RoadSegmentData[]): DetectedRoundabout[] {
  const drivable = roads.filter(
    (r) => r.type !== 'footway' && r.type !== 'track' && r.points.length >= 2
  );
  if (drivable.length === 0) return [];

  const results: DetectedRoundabout[] = [];
  const claimedIds = new Set<string>();

  const tryRegisterCircle = (pts: Vec2[], widths: number[], ids: string[], strict: boolean): boolean => {
    if (pts.length < 5) return false;
    // Deduplicate near-identical junction points so centroid isn't skewed
    const unique: Vec2[] = [];
    for (const p of pts) {
      if (!unique.some((u) => (u.x - p.x) ** 2 + (u.z - p.z) ** 2 < 1.0)) {
        unique.push(p);
      }
    }
    if (unique.length < 5) return false;

    const c = polygonCentroid(unique);
    let sumR = 0;
    let minR = Infinity;
    let maxR = -Infinity;
    for (const p of unique) {
      const r = Math.hypot(p.x - c.x, p.z - c.z);
      sumR += r;
      if (r < minR) minR = r;
      if (r > maxR) maxR = r;
    }
    const meanR = sumR / unique.length;
    if (meanR < 4.5 || meanR > 44) return false;

    // Circularity check: all ring vertices must hug the circle tightly
    const maxDev = strict ? 0.24 : 0.34;
    if ((maxR - meanR) / meanR > maxDev || (meanR - minR) / meanR > maxDev) {
      return false;
    }

    // Angular coverage check: vertices must span around the full circle (>= 270 deg)
    const angles = unique.map((p) => Math.atan2(p.z - c.z, p.x - c.x)).sort((a, b) => a - b);
    let maxGap = angles[0] + Math.PI * 2 - angles[angles.length - 1];
    for (let i = 1; i < angles.length; i++) {
      const gap = angles[i] - angles[i - 1];
      if (gap > maxGap) maxGap = gap;
    }
    if (maxGap > Math.PI * 0.65) return false;

    // Avoid duplicating an already-detected roundabout at the same center
    if (results.some((ex) => Math.hypot(ex.cx - c.x, ex.cz - c.z) < Math.max(ex.meanRadius, meanR) * 0.9)) {
      return false;
    }

    const avgW = widths.reduce((a, b) => a + b, 0) / Math.max(1, widths.length);
    const innerR = Math.max(1.2, meanR - avgW * 0.5);
    const outerR = meanR + avgW * 0.5;

    for (const id of ids) claimedIds.add(id);
    results.push({
      cx: c.x,
      cz: c.z,
      meanRadius: meanR,
      roadWidth: avgW,
      innerRadius: innerR,
      outerRadius: outerR,
      roadIds: new Set(ids),
    });
    return true;
  };

  // 1. Explicit OSM-tagged roundabouts (clustered if split into multiple ways)
  const tagged = drivable.filter((r) => r.isRoundabout);
  if (tagged.length > 0) {
    const clusters: Array<{ pts: Vec2[]; widths: number[]; ids: string[]; cx: number; cz: number }> = [];
    for (const r of tagged) {
      const c = polygonCentroid(r.points);
      const existing = clusters.find((cl) => Math.hypot(cl.cx - c.x, cl.cz - c.z) < 34);
      if (existing) {
        existing.pts.push(...r.points);
        existing.widths.push(r.width);
        existing.ids.push(r.id);
        const nc = polygonCentroid(existing.pts);
        existing.cx = nc.x;
        existing.cz = nc.z;
      } else {
        clusters.push({ pts: [...r.points], widths: [r.width], ids: [r.id], cx: c.x, cz: c.z });
      }
    }
    for (const cl of clusters) {
      tryRegisterCircle(cl.pts, cl.widths, cl.ids, false);
    }
  }

  // 2. Untagged single closed-loop circular roads (like a roundabout way missing `junction=roundabout`)
  for (const r of drivable) {
    if (claimedIds.has(r.id) || r.points.length < 6) continue;
    const first = r.points[0];
    const last = r.points[r.points.length - 1];
    if (Math.hypot(first.x - last.x, first.z - last.z) < 6.5) {
      tryRegisterCircle(r.points, [r.width], [r.id], true);
    }
  }

  // 3. Untagged multi-way circular rings (2–8 short curved ways stitched end-to-end into a circle)
  const shortWays = drivable.filter((r) => {
    if (claimedIds.has(r.id)) return false;
    let totalLen = 0;
    for (let i = 0; i < r.points.length - 1; i++) {
      totalLen += Math.hypot(r.points[i + 1].x - r.points[i].x, r.points[i + 1].z - r.points[i].z);
    }
    return totalLen >= 4 && totalLen <= 120;
  });

  if (shortWays.length >= 2) {
    // Build endpoint graph connecting ways whose endpoints meet within 2.5m
    const nodeSnap = (p: Vec2) => `${Math.round(p.x / 2.2)},${Math.round(p.z / 2.2)}`;
    const adj = new Map<string, Array<{ road: RoadSegmentData; toKey: string }>>();
    const addEdge = (kFrom: string, kTo: string, road: RoadSegmentData) => {
      if (kFrom === kTo) return;
      let list = adj.get(kFrom);
      if (!list) {
        list = [];
        adj.set(kFrom, list);
      }
      list.push({ road, toKey: kTo });
    };

    for (const r of shortWays) {
      const kA = nodeSnap(r.points[0]);
      const kB = nodeSnap(r.points[r.points.length - 1]);
      addEdge(kA, kB, r);
      if (!r.oneway) addEdge(kB, kA, r);
    }

    // Small bounded DFS for short cycles of 2..8 ways
    for (const startRoad of shortWays) {
      if (claimedIds.has(startRoad.id)) continue;
      const startKey = nodeSnap(startRoad.points[0]);
      const nextKey = nodeSnap(startRoad.points[startRoad.points.length - 1]);
      if (startKey === nextKey) continue;

      const pathRoads: RoadSegmentData[] = [startRoad];
      const usedRoadIds = new Set<string>([startRoad.id]);
      let foundCycle = false;

      const dfs = (curKey: string, depth: number) => {
        if (foundCycle || depth > 7) return;
        const edges = adj.get(curKey);
        if (!edges) return;
        for (const e of edges) {
          if (usedRoadIds.has(e.road.id) || claimedIds.has(e.road.id)) continue;
          pathRoads.push(e.road);
          usedRoadIds.add(e.road.id);

          if (e.toKey === startKey && pathRoads.length >= 2) {
            const pts: Vec2[] = [];
            const widths: number[] = [];
            const ids: string[] = [];
            for (const pr of pathRoads) {
              pts.push(...pr.points);
              widths.push(pr.width);
              ids.push(pr.id);
            }
            if (tryRegisterCircle(pts, widths, ids, true)) {
              foundCycle = true;
              return;
            }
          } else {
            dfs(e.toKey, depth + 1);
          }

          pathRoads.pop();
          usedRoadIds.delete(e.road.id);
          if (foundCycle) return;
        }
      };

      dfs(nextKey, 1);
    }
  }

  return results;
}
