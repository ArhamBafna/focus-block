/**
 * Icon generator — creates the Focus Blocker brand icons at 16/48/128 px
 * from the Wispr Flow design tokens (see DESIGN.md and popup/App.css):
 *   fathom #034f46 (teal) background, lumen #ffffeb (cream) shield,
 *   dawn #f0d7ff accent check.
 *
 * No dependencies: shapes are rasterised here and the PNG is encoded with
 * Node's built-in zlib. The previous version needed the `canvas` native module,
 * which pulled a compiled binary and install scripts into a build that otherwise
 * has none (FB-SEC-028).
 *
 *   npm run icons
 *
 * Output overwrites icons/icon16.png, icon48.png, icon128.png — commit them.
 */

import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const iconsDir = join(__dirname, "..", "icons");
mkdirSync(iconsDir, { recursive: true });

// ── Design tokens ─────────────────────────────────────────────────────────────
const COLOR_BG = [0x03, 0x4f, 0x46]; // fathom — teal surface
const COLOR_SHIELD = [0xff, 0xff, 0xeb]; // lumen — cream silhouette
const COLOR_CHECK = [0x03, 0x4f, 0x46]; // fathom again, punched into the shield

// ── Geometry ──────────────────────────────────────────────────────────────────

/** Shield silhouette as a closed polygon sampled from the original quadratic path. */
function shieldPolygon(size) {
  const u = size / 128;
  const s = 84 * u;
  const x = (size - s) / 2;
  const y = 22 * u;
  const at = (fx, fy) => [x + fx * s, y + fy * s];

  const points = [];
  const quadTo = (cx, cy, px, py, steps = 40) => {
    const [sx, sy] = points[points.length - 1];
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const mt = 1 - t;
      points.push([
        mt * mt * sx + 2 * mt * t * cx + t * t * px,
        mt * mt * sy + 2 * mt * t * cy + t * t * py,
      ]);
    }
  };

  points.push(at(0.5, 0), at(1, 0.26), at(1, 0.58));
  quadTo(x + s, y + 0.86 * s, x + 0.5 * s, y + s);
  quadTo(x, y + 0.86 * s, x, y + 0.58 * s);
  points.push(at(0, 0.26));
  return points;
}

function inPolygon(px, py, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function inRoundedSquare(px, py, size, radius) {
  if (px < 0 || py < 0 || px > size || py > size) return false;
  const cx = Math.min(Math.max(px, radius), size - radius);
  const cy = Math.min(Math.max(py, radius), size - radius);
  return (px - cx) ** 2 + (py - cy) ** 2 <= radius ** 2;
}

function distanceToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  const t =
    lengthSquared === 0
      ? 0
      : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// ── Rasteriser ────────────────────────────────────────────────────────────────

/** Sub-pixel samples per axis. 4 keeps edges smooth at 16 px without a blur. */
const SUPERSAMPLE = 4;

function renderIcon(size) {
  const u = size / 128; // design grid unit
  const radius = 28 * u;
  const s = 84 * u; // shield bounding box
  const x = (size - s) / 2;
  const y = 22 * u;
  const shield = shieldPolygon(size);
  const halfStroke = Math.max(1.5, 11 * u) / 2;

  // Check mark polyline inside the shield.
  const check = [
    [x + 0.28 * s, y + 0.5 * s],
    [x + 0.45 * s, y + 0.66 * s],
    [x + 0.74 * s, y + 0.32 * s],
  ];
  const onCheck = (px, py) =>
    distanceToSegment(px, py, ...check[0], ...check[1]) <= halfStroke ||
    distanceToSegment(px, py, ...check[1], ...check[2]) <= halfStroke;

  const rgba = Buffer.alloc(size * size * 4);
  const samples = SUPERSAMPLE * SUPERSAMPLE;

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let covered = 0;

      for (let sy = 0; sy < SUPERSAMPLE; sy++) {
        for (let sx = 0; sx < SUPERSAMPLE; sx++) {
          const fx = px + (sx + 0.5) / SUPERSAMPLE;
          const fy = py + (sy + 0.5) / SUPERSAMPLE;
          if (!inRoundedSquare(fx, fy, size, radius)) continue;

          let color = COLOR_BG;
          if (inPolygon(fx, fy, shield)) {
            color = onCheck(fx, fy) ? COLOR_CHECK : COLOR_SHIELD;
          }
          r += color[0];
          g += color[1];
          b += color[2];
          covered += 1;
        }
      }

      const i = (py * size + px) * 4;
      if (covered === 0) continue;
      rgba[i] = Math.round(r / covered);
      rgba[i + 1] = Math.round(g / covered);
      rgba[i + 2] = Math.round(b / covered);
      rgba[i + 3] = Math.round((covered / samples) * 255);
    }
  }

  return rgba;
}

// ── PNG encoder ───────────────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function encodePng(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // colour type: RGBA
  header[10] = 0; // deflate
  header[11] = 0; // adaptive filtering
  header[12] = 0; // no interlace

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0; // filter type: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

for (const size of [16, 48, 128]) {
  const file = join(iconsDir, `icon${size}.png`);
  writeFileSync(file, encodePng(size, renderIcon(size)));
  console.log(`Generated icon${size}.png`);
}
