// Perceptual pixel comparison for baseline screenshots.
//
// Colour distance is measured in YIQ space (the same weighting pixelmatch
// uses), so a threshold of 0.1 tolerates the slight ink and paper noise that
// font rasterisation produces while still catching moved or missing controls.
// A pixel that differs only because an edge moved by one pixel (anti-aliasing,
// sub-pixel text) is tolerated when `shiftTolerance` finds a matching colour in
// the other image within that radius; it is drawn yellow in the diff image.
const MAX_YIQ_DELTA = 35215;

function yiqDelta(a, i, b, j) {
  const blend = (value, alpha) => 255 + (value - 255) * (alpha / 255);
  const r1 = blend(a[i], a[i + 3]), g1 = blend(a[i + 1], a[i + 3]), b1 = blend(a[i + 2], a[i + 3]);
  const r2 = blend(b[j], b[j + 3]), g2 = blend(b[j + 1], b[j + 3]), b2 = blend(b[j + 2], b[j + 3]);
  const y = (r1 - r2) * 0.29889531 + (g1 - g2) * 0.58662247 + (b1 - b2) * 0.11448223;
  const iq = (r1 - r2) * 0.59597799 - (g1 - g2) * 0.2741761 - (b1 - b2) * 0.32180189;
  const q = (r1 - r2) * 0.21147017 - (g1 - g2) * 0.52261711 + (b1 - b2) * 0.31114694;
  return 0.5053 * y * y + 0.299 * iq * iq + 0.1957 * q * q;
}

function matchesNearby(source, target, x, y, width, height, radius, limit) {
  const i = (y * width + x) * 4;
  for (let dy = -radius; dy <= radius; dy++) {
    const yy = y + dy;
    if (yy < 0 || yy >= height) continue;
    for (let dx = -radius; dx <= radius; dx++) {
      const xx = x + dx;
      if ((dx === 0 && dy === 0) || xx < 0 || xx >= width) continue;
      if (yiqDelta(source, i, target, (yy * width + xx) * 4) <= limit) return true;
    }
  }
  return false;
}

/**
 * Compare two RGBA images of the same size.
 * @param {{width:number,height:number,data:Uint8Array}} expected
 * @param {{width:number,height:number,data:Uint8Array}} actual
 * @param {{threshold?:number, shiftTolerance?:number, masks?:Array<{x:number,y:number,width:number,height:number}>}} options
 */
export function diffImages(expected, actual, options = {}) {
  const threshold = options.threshold ?? 0.1;
  const radius = options.shiftTolerance ?? 1;
  const masks = options.masks ?? [];
  if (expected.width !== actual.width || expected.height !== actual.height) {
    return {
      sizeMismatch: true,
      differentPixels: Math.max(expected.width * expected.height, actual.width * actual.height),
      shiftedPixels: 0,
      totalPixels: Math.max(expected.width * expected.height, actual.width * actual.height),
      ratio: 1,
      diff: null,
      bounds: null,
    };
  }
  const { width, height } = expected;
  const limit = MAX_YIQ_DELTA * threshold * threshold;
  const diff = new Uint8Array(width * height * 4);
  const masked = new Uint8Array(width * height);
  for (const mask of masks) {
    const x0 = Math.max(0, Math.floor(mask.x)), y0 = Math.max(0, Math.floor(mask.y));
    const x1 = Math.min(width, Math.ceil(mask.x + mask.width)), y1 = Math.min(height, Math.ceil(mask.y + mask.height));
    for (let y = y0; y < y1; y++) masked.fill(1, y * width + x0, y * width + x1);
  }
  let different = 0, shifted = 0, considered = 0;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const i = p * 4;
      // Faded grayscale of the expected image as the diff background.
      const gray = 255 - 0.1 * (255 - (expected.data[i] * 0.3 + expected.data[i + 1] * 0.59 + expected.data[i + 2] * 0.11));
      diff[i] = diff[i + 1] = diff[i + 2] = gray;
      diff[i + 3] = 255;
      if (masked[p]) {
        diff[i] = 120; diff[i + 1] = 160; diff[i + 2] = 255;
        continue;
      }
      considered++;
      if (yiqDelta(expected.data, i, actual.data, i) <= limit) continue;
      if (radius > 0 &&
          matchesNearby(expected.data, actual.data, x, y, width, height, radius, limit) &&
          matchesNearby(actual.data, expected.data, x, y, width, height, radius, limit)) {
        shifted++;
        diff[i] = 255; diff[i + 1] = 200; diff[i + 2] = 0;
        continue;
      }
      different++;
      diff[i] = 230; diff[i + 1] = 20; diff[i + 2] = 40;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  return {
    sizeMismatch: false,
    differentPixels: different,
    shiftedPixels: shifted,
    totalPixels: considered,
    ratio: considered ? different / considered : 0,
    diff: { width, height, data: diff },
    bounds: maxX < 0 ? null : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 },
  };
}
