'use strict';

/*
 * KlackIt — procedural icon generator.
 *
 * Pure Node.js. Uses the built-in `zlib` to deflate PNG image data and a minimal
 * hand-rolled PNG encoder (RGBA, 8-bit, CRC32-checked chunks). Everything is drawn
 * programmatically into a supersampled RGBA buffer (signed-distance shapes, "over"
 * alpha compositing) and box-downsampled for clean anti-aliased edges.
 *
 * Outputs (assets/icons):
 *   tray.png / tray@2x.png                 16 & 32 px, white keycap outline (Windows tray)
 *   trayTemplate.png / trayTemplate@2x.png 16 & 32 px, black keycap outline (macOS template)
 *   icon.png                               256 px, violet keycap app icon with a white "K"
 *   icon.ico                               ICO container wrapping the 256 px PNG
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ICONS_DIR = path.resolve(__dirname, '..', 'assets', 'icons');
const SS = 4; // supersampling factor

// ---------------------------------------------------------------------------
// PNG encoding
// ---------------------------------------------------------------------------

let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// Encode a straight-alpha RGBA byte buffer (length w*h*4) as a PNG Buffer.
function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Drawing (supersampled float canvas, straight-alpha "over" compositing)
// ---------------------------------------------------------------------------

function makeCanvas(size) {
  return { size, data: new Float64Array(size * size * 4) };
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// Composite a coloured, partially-covered pixel over the existing canvas pixel.
function blend(cv, x, y, r, g, b, a) {
  if (a <= 0) return;
  const i = (y * cv.size + x) * 4;
  const da = cv.data[i + 3];
  const outA = a + da * (1 - a);
  if (outA <= 0) return;
  const inv = da * (1 - a);
  cv.data[i] = (r * a + cv.data[i] * inv) / outA;
  cv.data[i + 1] = (g * a + cv.data[i + 1] * inv) / outA;
  cv.data[i + 2] = (b * a + cv.data[i + 2] * inv) / outA;
  cv.data[i + 3] = outA;
}

// Signed distance to a rounded rectangle centred at (cx,cy). Negative = inside.
function sdfRoundRect(px, py, cx, cy, halfW, halfH, radius) {
  const dx = Math.abs(px - cx) - (halfW - radius);
  const dy = Math.abs(py - cy) - (halfH - radius);
  const ax = Math.max(dx, 0);
  const ay = Math.max(dy, 0);
  return Math.sqrt(ax * ax + ay * ay) + Math.min(Math.max(dx, dy), 0) - radius;
}

// Distance from a point to a line segment a-b.
function sdfSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const len2 = vx * vx + vy * vy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, (wx * vx + wy * vy) / len2)) : 0;
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return Math.sqrt(dx * dx + dy * dy);
}

// Iterate over every supersampled pixel, calling shape() to get an SDF value in
// device (supersampled) pixels; fill where sdf < 0 with ~1px anti-aliased edge.
function fillShape(cv, shape, colorFn) {
  for (let y = 0; y < cv.size; y++) {
    for (let x = 0; x < cv.size; x++) {
      const d = shape(x + 0.5, y + 0.5);
      const cov = clamp01(0.5 - d);
      if (cov <= 0) continue;
      const col = colorFn(x + 0.5, y + 0.5);
      blend(cv, x, y, col[0], col[1], col[2], cov * (col[3] === undefined ? 1 : col[3]));
    }
  }
}

// Box-downsample the supersampled canvas to `outSize`, returning an 8-bit RGBA Buffer.
function resolve(cv, outSize) {
  const out = Buffer.alloc(outSize * outSize * 4);
  const n = SS * SS;
  for (let y = 0; y < outSize; y++) {
    for (let x = 0; x < outSize; x++) {
      let ar = 0;
      let ag = 0;
      let ab = 0;
      let aa = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const i = ((y * SS + sy) * cv.size + (x * SS + sx)) * 4;
          const a = cv.data[i + 3];
          ar += cv.data[i] * a; // premultiplied average
          ag += cv.data[i + 1] * a;
          ab += cv.data[i + 2] * a;
          aa += a;
        }
      }
      const outA = aa / n;
      const o = (y * outSize + x) * 4;
      if (aa > 0) {
        out[o] = Math.round(clamp01(ar / aa) * 255);
        out[o + 1] = Math.round(clamp01(ag / aa) * 255);
        out[o + 2] = Math.round(clamp01(ab / aa) * 255);
      }
      out[o + 3] = Math.round(clamp01(outA) * 255);
    }
  }
  return out;
}

function hex(h) {
  return [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255];
}

// ---------------------------------------------------------------------------
// Icon compositions
// ---------------------------------------------------------------------------

// A keycap outline glyph (rounded outer square + concentric inner square) in a
// single flat colour on transparent. Used for the tray icons.
function renderTrayGlyph(outSize, color) {
  const S = outSize * SS;
  const cv = makeCanvas(S);
  const c = S / 2;
  const [r, g, b] = color;

  const outerHalf = S * 0.36;
  const outerRadius = S * 0.22;
  const innerHalf = S * 0.2;
  const innerRadius = S * 0.12;
  const stroke = S * 0.09;

  // Outer rounded-square outline (the keycap edge).
  fillShape(
    cv,
    (px, py) => Math.abs(sdfRoundRect(px, py, c, c, outerHalf, outerHalf, outerRadius)) - stroke / 2,
    () => [r, g, b, 1]
  );
  // Inner rounded-square outline (the keycap top face).
  fillShape(
    cv,
    (px, py) => Math.abs(sdfRoundRect(px, py, c, c, innerHalf, innerHalf, innerRadius)) - stroke * 0.42,
    () => [r, g, b, 0.9]
  );

  return encodePng(outSize, outSize, resolve(cv, outSize));
}

// The 256px app icon: violet gradient rounded square, a lighter inset keycap, and a white "K".
function renderAppIcon(outSize) {
  const S = outSize * SS;
  const cv = makeCanvas(S);
  const c = S / 2;

  const topCol = hex('#8B5CF6');
  const botCol = hex('#6D28D9');

  // Background rounded square with a vertical violet gradient.
  const bgHalf = S * 0.5;
  const bgRadius = S * 0.225;
  fillShape(
    cv,
    (px, py) => sdfRoundRect(px, py, c, c, bgHalf, bgHalf, bgRadius),
    (px, py) => {
      const t = clamp01(py / S);
      return [
        topCol[0] + (botCol[0] - topCol[0]) * t,
        topCol[1] + (botCol[1] - topCol[1]) * t,
        topCol[2] + (botCol[2] - topCol[2]) * t,
        1,
      ];
    }
  );

  // Inset keycap: a soft top-lit highlight and a darker base edge for depth.
  const capHalf = S * 0.32;
  const capRadius = S * 0.13;
  const capCy = c + S * 0.012;
  fillShape(
    cv,
    (px, py) => sdfRoundRect(px, py, c, capCy + S * 0.02, capHalf, capHalf, capRadius),
    () => [0, 0, 0, 0.18] // drop shadow / base
  );
  fillShape(
    cv,
    (px, py) => sdfRoundRect(px, py, c, capCy, capHalf, capHalf, capRadius),
    (px, py) => {
      const t = clamp01((py - (capCy - capHalf)) / (2 * capHalf));
      // Lighter violet at the top fading to the mid violet at the bottom.
      const a = hex('#A78BFA');
      const bcol = hex('#7C3AED');
      return [a[0] + (bcol[0] - a[0]) * t, a[1] + (bcol[1] - a[1]) * t, a[2] + (bcol[2] - a[2]) * t, 1];
    }
  );

  // White "K": vertical stem + two diagonals, drawn as thick line segments.
  const thick = S * 0.055;
  const kx = c - S * 0.085;
  const kTop = capCy - S * 0.16;
  const kBot = capCy + S * 0.16;
  const kMid = capCy;
  const armTopX = c + S * 0.11;
  const armTopY = capCy - S * 0.16;
  const armBotX = c + S * 0.12;
  const armBotY = capCy + S * 0.16;
  const kSegs = [
    [kx, kTop, kx, kBot],
    [kx, kMid, armTopX, armTopY],
    [kx, kMid, armBotX, armBotY],
  ];
  fillShape(
    cv,
    (px, py) => {
      let d = Infinity;
      for (const s of kSegs) d = Math.min(d, sdfSegment(px, py, s[0], s[1], s[2], s[3]));
      return d - thick / 2;
    },
    () => [1, 1, 1, 1]
  );

  return encodePng(outSize, outSize, resolve(cv, outSize));
}

// Wrap a PNG in a single-image ICO container (PNG-in-ICO, valid since Vista).
function pngToIco(png) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(1, 4); // image count

  const entry = Buffer.alloc(16);
  entry[0] = 0; // width 0 => 256
  entry[1] = 0; // height 0 => 256
  entry[2] = 0; // palette
  entry[3] = 0; // reserved
  entry.writeUInt16LE(1, 4); // colour planes
  entry.writeUInt16LE(32, 6); // bits per pixel
  entry.writeUInt32LE(png.length, 8); // image data size
  entry.writeUInt32LE(6 + 16, 12); // offset to image data

  return Buffer.concat([header, entry, png]);
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

function main() {
  fs.mkdirSync(ICONS_DIR, { recursive: true });

  const white = [1, 1, 1];
  const black = [0, 0, 0];

  const outputs = [
    ['tray.png', renderTrayGlyph(16, white)],
    ['tray@2x.png', renderTrayGlyph(32, white)],
    ['trayTemplate.png', renderTrayGlyph(16, black)],
    ['trayTemplate@2x.png', renderTrayGlyph(32, black)],
  ];

  // icon.png at 512px — electron-builder requires >= 512 for macOS icons.
  // The ICO keeps a 256px image (ICO directory entries top out at 256).
  outputs.push(['icon.png', renderAppIcon(512)]);
  outputs.push(['icon.ico', pngToIco(renderAppIcon(256))]);

  let bytes = 0;
  for (const [name, buf] of outputs) {
    fs.writeFileSync(path.join(ICONS_DIR, name), buf);
    bytes += buf.length;
  }

  console.log(`Generated ${outputs.length} icon files (${(bytes / 1024).toFixed(1)} KB) in assets/icons`);
}

main();
