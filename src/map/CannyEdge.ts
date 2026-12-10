/**
 * Pure TypeScript Canny Edge Detection pipeline for aerial/satellite imagery:
 * 1. Luminance grayscale
 * 2. 5x5 Gaussian blur
 * 3. Sobel gradient magnitude + quantized direction
 * 4. Non-maximum suppression
 * 5. Double-thresholding & hysteresis edge tracking
 */
export function runCannyEdgeDetection(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  lowThreshold = 22,
  highThreshold = 54
): Uint8Array {
  const n = width * height;
  const gray = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const p = i * 4;
    gray[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
  }

  // 5x5 separable-style Gaussian blur (sigma ~ 1.4)
  const blurred = new Float32Array(n);
  const k = [1, 4, 6, 4, 1];
  const temp = new Float32Array(n);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let d = -2; d <= 2; d++) {
        const sx = Math.max(0, Math.min(width - 1, x + d));
        sum += gray[row + sx] * k[d + 2];
      }
      temp[row + x] = sum / 16;
    }
  }

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let d = -2; d <= 2; d++) {
        const sy = Math.max(0, Math.min(height - 1, y + d));
        sum += temp[sy * width + x] * k[d + 2];
      }
      blurred[row + x] = sum / 16;
    }
  }

  // Sobel gradients
  const mag = new Float32Array(n);
  const dir = new Uint8Array(n); // 0, 1 (45deg), 2 (90deg), 3 (135deg)

  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      const tl = blurred[i - width - 1];
      const tc = blurred[i - width];
      const tr = blurred[i - width + 1];
      const ml = blurred[i - 1];
      const mr = blurred[i + 1];
      const bl = blurred[i + width - 1];
      const bc = blurred[i + width];
      const br = blurred[i + width + 1];

      const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
      const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
      mag[i] = Math.hypot(gx, gy);

      let angle = (Math.atan2(gy, gx) * 180) / Math.PI;
      if (angle < 0) angle += 180;
      if (angle < 22.5 || angle >= 157.5) dir[i] = 0;
      else if (angle < 67.5) dir[i] = 1;
      else if (angle < 112.5) dir[i] = 2;
      else dir[i] = 3;
    }
  }

  // Non-maximum suppression
  const nms = new Float32Array(n);
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      const m = mag[i];
      if (m < lowThreshold) continue;

      let m1 = 0;
      let m2 = 0;
      const d = dir[i];
      if (d === 0) {
        m1 = mag[i - 1];
        m2 = mag[i + 1];
      } else if (d === 1) {
        m1 = mag[i - width + 1];
        m2 = mag[i + width - 1];
      } else if (d === 2) {
        m1 = mag[i - width];
        m2 = mag[i + width];
      } else {
        m1 = mag[i - width - 1];
        m2 = mag[i + width + 1];
      }

      if (m >= m1 && m >= m2) nms[i] = m;
    }
  }

  // Double threshold + iterative hysteresis
  const edges = new Uint8Array(n);
  const stack: number[] = [];

  for (let i = 0; i < n; i++) {
    if (nms[i] >= highThreshold) {
      edges[i] = 255;
      stack.push(i);
    } else if (nms[i] >= lowThreshold) {
      edges[i] = 128; // weak candidate
    }
  }

  while (stack.length > 0) {
    const idx = stack.pop()!;
    const x = idx % width;
    const y = (idx / width) | 0;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny <= 0 || ny >= height - 1) continue;
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        if (nx <= 0 || nx >= width - 1) continue;
        const ni = ny * width + nx;
        if (edges[ni] === 128) {
          edges[ni] = 255;
          stack.push(ni);
        }
      }
    }
  }

  for (let i = 0; i < n; i++) {
    if (edges[i] !== 255) edges[i] = 0;
  }

  return edges;
}
