#!/usr/bin/env node
/* ============================================================
   DRIFTGLASS · headless harness
   An instrument for distributional authorship.

   A generative artwork is a probability distribution wearing
   one sample as a mask. This tool surveys the distribution of
   any generative system — canvas code, raw pixel functions, or
   ANY external renderer you can script — and lets you map it,
   sign it, and protect it in CI.

   Commands:
     survey   sample a field, print its report, write a signature
     drift    compare two signatures (or a live survey vs one)
     verify   survey a system against a shipped signature; exit 0/1

   Zero dependencies. Node >= 18.
   Signature format is compatible with the DriftGlass browser
   instrument (same 22 perceptual features, same quantiles).
   ============================================================ */

import { readFileSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";

/* ---------------- deterministic PRNG (identical to browser) ---------------- */
export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const seedRng = (seed) => mulberry32(((seed * 2654435761) ^ 0x9E3779B9) >>> 0);

/* ---------------- OKLab ---------------- */
function s2l(c) { return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
function rgbToOklab(r, g, b) {
  r = s2l(r); g = s2l(g); b = s2l(b);
  let l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  let m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  let s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  l = Math.cbrt(l); m = Math.cbrt(m); s = Math.cbrt(s);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}
function oklabToRgb(L, a, b) {
  let l = L + 0.3963377774 * a + 0.2158037573 * b;
  let m = L - 0.1055613458 * a - 0.0638541728 * b;
  let s = L - 0.0894841775 * a - 1.2914855480 * b;
  l = l * l * l; m = m * m * m; s = s * s * s;
  const R = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const G = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const B = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
  const gm = (c) => { c = Math.max(0, Math.min(1, c)); return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055; };
  return [gm(R), gm(G), gm(B)];
}
const to255 = (v) => Math.round(Math.max(0, Math.min(1, v)) * 255);
const rgbHex = ([r, g, b]) => "#" + [r, g, b].map((v) => to255(v).toString(16).padStart(2, "0")).join("");

/* ---------------- small stats ---------------- */
const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
function std(a) { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) * (x - m)))); }
export function quantiles(arr, k) {
  const a = arr.slice().sort((x, y) => x - y); const out = [];
  for (let i = 0; i < k; i++) {
    const p = (i / (k - 1)) * (a.length - 1);
    const lo = Math.floor(p), hi = Math.min(a.length - 1, lo + 1), f = p - lo;
    out.push(a[lo] * (1 - f) + a[hi] * f);
  }
  return out;
}
function pearson(a, b) {
  const ma = mean(a), mb = mean(b);
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < a.length; i++) { const x = a[i] - ma, y = b[i] - mb; num += x * y; da += x * x; db += y * y; }
  const d = Math.sqrt(da * db);
  return d < 1e-9 ? 1 : num / d;
}

/* ---------------- perceptual features (identical to browser) ----------------
   22 dims: 10 interpretable + 12-bin chroma-weighted hue histogram */
export const FEAT_NAMES = [
  "lightness", "contrast", "chroma", "hue focus", "edge density",
  "fine texture", "coverage", "symmetry", "spread", "off-center",
  "h0", "h1", "h2", "h3", "h4", "h5", "h6", "h7", "h8", "h9", "h10", "h11",
];
const FEAT_WORDS = [
  ["brighter", "darker"],
  ["higher contrast", "flatter"],
  ["more saturated", "more muted"],
  ["narrower palette", "wider palette"],
  ["busier linework", "calmer linework"],
  ["finer grain", "softer grain"],
  ["denser", "sparser"],
  ["more symmetric", "more asymmetric"],
  ["more dispersed", "more centered"],
  ["more off-axis", "more centered composition"],
];
export const TEMPORAL_NAMES = ["motion energy", "motion roughness", "flicker", "chroma flux"];
const TEMPORAL_WORDS = [
  ["faster motion", "calmer motion"],
  ["jerkier motion", "smoother motion"],
  ["more flicker", "steadier light"],
  ["more color motion", "steadier color"],
];
const GRID = 50;

export function extractFeatures(data, S) {
  const step = Math.max(1, Math.floor(S / GRID));
  const N = GRID * GRID;
  const Lg = new Float32Array(N), Ag = new Float32Array(N), Bg = new Float32Array(N);
  let sumL = 0, sumL2 = 0;
  for (let gy = 0; gy < GRID; gy++) {
    for (let gx = 0; gx < GRID; gx++) {
      const px = ((gy * step) * S + gx * step) * 4;
      const [L, a, b] = rgbToOklab(data[px] / 255, data[px + 1] / 255, data[px + 2] / 255);
      const i = gy * GRID + gx;
      Lg[i] = L; Ag[i] = a; Bg[i] = b;
      sumL += L; sumL2 += L * L;
    }
  }
  const meanL = sumL / N;
  const stdL = Math.sqrt(Math.max(0, sumL2 / N - meanL * meanL));

  const bL = [], bA = [], bB = [];
  for (let i = 0; i < GRID; i++) {
    for (const idx of [i, (GRID - 1) * GRID + i, i * GRID, i * GRID + (GRID - 1)]) {
      bL.push(Lg[idx]); bA.push(Ag[idx]); bB.push(Bg[idx]);
    }
  }
  const med = (a) => { const s = a.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  const bgL = med(bL), bgA = med(bA), bgB = med(bB);

  let covered = 0, wSum = 0, cx = 0, cy = 0;
  let chromaSum = 0, vx = 0, vy = 0;
  const hist = new Float32Array(12);
  const binW = new Float32Array(12), binL = new Float32Array(12),
    binA = new Float32Array(12), binB = new Float32Array(12);
  for (let gy = 0; gy < GRID; gy++) {
    for (let gx = 0; gx < GRID; gx++) {
      const i = gy * GRID + gx;
      const dL = Math.abs(Lg[i] - bgL);
      const dC = Math.hypot(Ag[i] - bgA, Bg[i] - bgB);
      if (dL > 0.09 || dC > 0.06) covered++;
      const w = dL + dC;
      wSum += w; cx += w * gx; cy += w * gy;
      const ch = Math.hypot(Ag[i], Bg[i]);
      if (ch > 0.02) {
        const ang = Math.atan2(Bg[i], Ag[i]);
        const bin = Math.min(11, Math.floor(((ang + Math.PI) / (2 * Math.PI)) * 12));
        hist[bin] += ch; chromaSum += ch;
        vx += ch * Math.cos(ang); vy += ch * Math.sin(ang);
        binW[bin] += ch; binL[bin] += Lg[i] * ch; binA[bin] += Ag[i] * ch; binB[bin] += Bg[i] * ch;
      }
    }
  }
  const coverage = covered / N;
  const meanChroma = chromaSum / N;
  const hueFocus = chromaSum > 1e-6 ? Math.hypot(vx, vy) / chromaSum : 0;
  let spread = 0, off = 0;
  if (wSum > 1e-6) {
    cx /= wSum; cy /= wSum;
    let dsum = 0;
    for (let gy = 0; gy < GRID; gy++)
      for (let gx = 0; gx < GRID; gx++) {
        const i = gy * GRID + gx;
        const w = Math.abs(Lg[i] - bgL) + Math.hypot(Ag[i] - bgA, Bg[i] - bgB);
        dsum += w * Math.hypot(gx - cx, gy - cy);
      }
    spread = dsum / wSum / (GRID / 2);
    off = Math.hypot(cx - GRID / 2, cy - GRID / 2) / (GRID / 2);
  }

  let edge = 0;
  for (let y = 1; y < GRID - 1; y++)
    for (let x = 1; x < GRID - 1; x++) {
      const i = y * GRID + x;
      const gx =
        -Lg[i - GRID - 1] - 2 * Lg[i - 1] - Lg[i + GRID - 1] +
        Lg[i - GRID + 1] + 2 * Lg[i + 1] + Lg[i + GRID + 1];
      const gy =
        -Lg[i - GRID - 1] - 2 * Lg[i - GRID] - Lg[i - GRID + 1] +
        Lg[i + GRID - 1] + 2 * Lg[i + GRID] + Lg[i + GRID + 1];
      edge += Math.hypot(gx, gy);
    }
  edge /= (GRID - 2) * (GRID - 2);

  let hif = 0;
  for (let y = 1; y < GRID - 1; y++)
    for (let x = 1; x < GRID - 1; x++) {
      const i = y * GRID + x;
      const bl =
        (Lg[i - GRID - 1] + Lg[i - GRID] + Lg[i - GRID + 1] +
          Lg[i - 1] + Lg[i] + Lg[i + 1] +
          Lg[i + GRID - 1] + Lg[i + GRID] + Lg[i + GRID + 1]) / 9;
      hif += Math.abs(Lg[i] - bl);
    }
  hif /= (GRID - 2) * (GRID - 2);

  const left = [], right = [];
  for (let y = 0; y < GRID; y++)
    for (let x = 0; x < GRID; x++) { left.push(Lg[y * GRID + x]); right.push(Lg[y * GRID + (GRID - 1 - x)]); }
  const sym = (pearson(left, right) + 1) / 2;

  const vec = [meanL, stdL, meanChroma, hueFocus, edge, hif, coverage, sym, spread, off];
  for (let b = 0; b < 12; b++) vec.push(chromaSum > 1e-6 ? hist[b] / chromaSum : 0);
  return {
    vec,
    bins: { w: Array.from(binW), L: Array.from(binL), A: Array.from(binA), B: Array.from(binB) },
    grid: { Lg, Ag, Bg },
  };
}

/* ---------------- standardize / PCA / k-means / rarity ---------------- */
function standardize(X) {
  const d = X[0].length, n = X.length;
  const means = new Array(d).fill(0), stds = new Array(d).fill(0);
  X.forEach((r) => r.forEach((v, j) => (means[j] += v / n)));
  X.forEach((r) => r.forEach((v, j) => (stds[j] += ((v - means[j]) ** 2) / n)));
  for (let j = 0; j < d; j++) stds[j] = Math.sqrt(stds[j]) || 1;
  const Z = X.map((r) => r.map((v, j) => (v - means[j]) / stds[j]));
  return { Z, means, stds };
}
function pca2(Z) {
  const n = Z.length, d = Z[0].length;
  const Cv = Array.from({ length: d }, () => new Array(d).fill(0));
  Z.forEach((r) => { for (let i = 0; i < d; i++) for (let j = 0; j < d; j++) Cv[i][j] += (r[i] * r[j]) / n; });
  const power = (M) => {
    let v = new Array(d).fill(0).map((_, i) => 1 / (i + 1));
    for (let it = 0; it < 200; it++) {
      const w = new Array(d).fill(0);
      for (let i = 0; i < d; i++) for (let j = 0; j < d; j++) w[i] += M[i][j] * v[j];
      const nm = Math.sqrt(w.reduce((s, x) => s + x * x, 0)) || 1;
      v = w.map((x) => x / nm);
    }
    let lam = 0;
    for (let i = 0; i < d; i++) { let s = 0; for (let j = 0; j < d; j++) s += M[i][j] * v[j]; lam += v[i] * s; }
    return { v, lam };
  };
  const p1 = power(Cv);
  for (let i = 0; i < d; i++) for (let j = 0; j < d; j++) Cv[i][j] -= p1.lam * p1.v[i] * p1.v[j];
  const p2 = power(Cv);
  return Z.map((r) => [
    r.reduce((s, x, j) => s + x * p1.v[j], 0),
    r.reduce((s, x, j) => s + x * p2.v[j], 0),
  ]);
}
function kmeans(Z, k, seed) {
  const rng = mulberry32(seed); const n = Z.length, d = Z[0].length;
  const dist2 = (a, b) => { let s = 0; for (let j = 0; j < d; j++) { const x = a[j] - b[j]; s += x * x; } return s; };
  const centers = [Z[Math.floor(rng() * n)].slice()];
  while (centers.length < k) {
    const D = Z.map((p) => Math.min(...centers.map((c) => dist2(p, c))));
    const tot = D.reduce((s, x) => s + x, 0) || 1;
    let r = rng() * tot, idx = 0;
    for (let i = 0; i < n; i++) { r -= D[i]; if (r <= 0) { idx = i; break; } }
    centers.push(Z[idx].slice());
  }
  let labels = new Array(n).fill(0);
  for (let it = 0; it < 40; it++) {
    labels = Z.map((p) => {
      let best = 0, bd = Infinity;
      centers.forEach((c, ci) => { const dd = dist2(p, c); if (dd < bd) { bd = dd; best = ci; } });
      return best;
    });
    const sums = Array.from({ length: k }, () => new Array(d).fill(0));
    const cnt = new Array(k).fill(0);
    Z.forEach((p, i) => { cnt[labels[i]]++; p.forEach((v, j) => (sums[labels[i]][j] += v)); });
    for (let c = 0; c < k; c++) if (cnt[c] > 0) for (let j = 0; j < d; j++) centers[c][j] = sums[c][j] / cnt[c];
  }
  return { labels, centers };
}
function rarityScores(Z) {
  const n = Z.length, d = Z[0].length, K = Math.min(5, n - 1);
  const out = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const ds = [];
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      let s = 0;
      for (let t = 0; t < d; t++) { const x = Z[i][t] - Z[j][t]; s += x * x; }
      ds.push(Math.sqrt(s));
    }
    ds.sort((a, b) => a - b);
    out[i] = mean(ds.slice(0, K));
  }
  return out;
}

/* ---------------- PNG codec (pure JS, zero deps) ---------------- */
const CRC_T = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_T[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
export function encodePng(rgba, w, h) {
  const chunk = (type, data) => {
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc(h * (1 + w * 4));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + w * 4)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4)
      .copy(raw, y * (1 + w * 4) + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
export function decodePng(buf) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) throw new Error("not a PNG");
  let pos = 8, ihdr = null;
  const idats = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      ihdr = {
        w: data.readUInt32BE(0), h: data.readUInt32BE(4),
        depth: data[8], color: data[9], interlace: data[12],
      };
    } else if (type === "IDAT") idats.push(data);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  if (!ihdr) throw new Error("PNG missing IHDR");
  if (ihdr.depth !== 8) throw new Error("only 8-bit PNGs supported (got depth " + ihdr.depth + ")");
  if (ihdr.interlace !== 0) throw new Error("interlaced PNGs not supported — export non-interlaced");
  const chMap = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const ch = chMap[ihdr.color];
  if (!ch) throw new Error("indexed/palette PNGs not supported — export RGB or RGBA");
  const raw = zlib.inflateSync(Buffer.concat(idats));
  const { w, h } = ihdr;
  const stride = w * ch;
  const out = new Uint8ClampedArray(w * h * 4);
  const prev = Buffer.alloc(stride);
  const cur = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    raw.copy(cur, 0, y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0;
      const b = prev[x];
      const c = x >= ch ? prev[x - ch] : 0;
      let v = cur[x];
      if (filter === 1) v = (v + a) & 255;
      else if (filter === 2) v = (v + b) & 255;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      } else if (filter !== 0) throw new Error("bad PNG filter " + filter);
      cur[x] = v;
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (ch === 1) { const g = cur[x]; out[o] = g; out[o + 1] = g; out[o + 2] = g; out[o + 3] = 255; }
      else if (ch === 2) { const g = cur[x * 2]; out[o] = g; out[o + 1] = g; out[o + 2] = g; out[o + 3] = cur[x * 2 + 1]; }
      else if (ch === 3) { out[o] = cur[x * 3]; out[o + 1] = cur[x * 3 + 1]; out[o + 2] = cur[x * 3 + 2]; out[o + 3] = 255; }
      else { out[o] = cur[x * 4]; out[o + 1] = cur[x * 4 + 1]; out[o + 2] = cur[x * 4 + 2]; out[o + 3] = cur[x * 4 + 3]; }
    }
    cur.copy(prev);
  }
  return { data: out, w, h };
}
function decodePpm(buf) {
  if (buf[0] !== 0x50 || buf[1] !== 0x36) throw new Error("not a P6 PPM");
  let pos = 2;
  const tok = () => {
    while (pos < buf.length) {
      while (pos < buf.length && (buf[pos] === 32 || buf[pos] === 9 || buf[pos] === 10 || buf[pos] === 13)) pos++;
      if (buf[pos] === 35) { while (pos < buf.length && buf[pos] !== 10) pos++; continue; }
      break;
    }
    let s = "";
    while (pos < buf.length && buf[pos] > 32) s += String.fromCharCode(buf[pos++]);
    return s;
  };
  const w = parseInt(tok()), h = parseInt(tok()), maxv = parseInt(tok());
  pos++; // single whitespace after maxval
  if (maxv !== 255) throw new Error("PPM maxval must be 255");
  const out = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    out[i * 4] = buf[pos + i * 3];
    out[i * 4 + 1] = buf[pos + i * 3 + 1];
    out[i * 4 + 2] = buf[pos + i * 3 + 2];
    out[i * 4 + 3] = 255;
  }
  return { data: out, w, h };
}
function decodeImageFile(path) {
  const buf = readFileSync(path);
  const img = (buf[0] === 0x89) ? decodePng(buf) : decodePpm(buf);
  // center-crop to square if needed
  if (img.w === img.h) return img;
  const s = Math.min(img.w, img.h);
  const ox = Math.floor((img.w - s) / 2), oy = Math.floor((img.h - s) / 2);
  const out = new Uint8ClampedArray(s * s * 4);
  for (let y = 0; y < s; y++)
    for (let x = 0; x < s; x++) {
      const src = ((y + oy) * img.w + (x + ox)) * 4, dst = (y * s + x) * 4;
      out[dst] = img.data[src]; out[dst + 1] = img.data[src + 1];
      out[dst + 2] = img.data[src + 2]; out[dst + 3] = img.data[src + 3];
    }
  return { data: out, w: s, h: s };
}

/* ---------------- adapters ----------------
   Every adapter yields: render(seed) -> {data: RGBA Uint8ClampedArray, size}
   Temporal adapters yield: renderFrame(seed, t) -> same. */
async function makeAdapter(opts) {
  const { adapter, size, temporal } = opts;
  if (adapter === "pixels") {
    if (!opts.module) die("pixels adapter needs --module ./generator.mjs");
    const mod = await import(pathToFileURL(resolve(opts.module)).href);
    if (temporal) {
      if (typeof mod.frame !== "function")
        die("temporal pixels adapter needs: export function frame(rng, size, t) -> RGBA array");
      return {
        label: opts.module,
        renderFrame: (seed, t) => ({ data: coerceRgba(mod.frame(seedRng(seed), size, t), size), size }),
      };
    }
    if (typeof mod.pixels !== "function")
      die("pixels adapter needs: export function pixels(rng, size) -> RGBA array (length size*size*4)");
    return {
      label: opts.module,
      render: (seed) => ({ data: coerceRgba(mod.pixels(seedRng(seed), size), size), size }),
    };
  }
  if (adapter === "canvas") {
    if (!opts.module) die("canvas adapter needs --module ./generator.mjs");
    let createCanvas;
    try { ({ createCanvas } = await import("canvas")); }
    catch (e) {
      die("canvas adapter requires the optional 'canvas' package:\n  npm i canvas\nor use the pixels/exec adapters (zero deps).");
    }
    const mod = await import(pathToFileURL(resolve(opts.module)).href);
    const cnv = createCanvas(size, size);
    const ctx = cnv.getContext("2d");
    const snap = () => new Uint8ClampedArray(ctx.getImageData(0, 0, size, size).data);
    if (temporal) {
      if (typeof mod.drawFrame !== "function")
        die("temporal canvas adapter needs: export function drawFrame(ctx, rng, size, t)");
      return {
        label: opts.module,
        renderFrame: (seed, t) => {
          ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.clearRect(0, 0, size, size);
          mod.drawFrame(ctx, seedRng(seed), size, t);
          return { data: snap(), size };
        },
      };
    }
    if (typeof mod.draw !== "function")
      die("canvas adapter needs: export function draw(ctx, rng, size)  — same contract as the DriftGlass browser instrument");
    return {
      label: opts.module,
      render: (seed) => {
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.clearRect(0, 0, size, size);
        mod.draw(ctx, seedRng(seed), size);
        return { data: snap(), size };
      },
    };
  }
  if (adapter === "exec") {
    if (!opts.cmd) die('exec adapter needs --cmd "your-renderer --seed {seed} --size {size} --out {out}"');
    const runOnce = (seed, t, frame) => {
      const out = join(tmpdir(), "dg-" + process.pid + "-" + seed + "-" + (frame ?? 0) + ".png");
      const cmd = opts.cmd
        .replaceAll("{seed}", String(seed))
        .replaceAll("{size}", String(size))
        .replaceAll("{t}", t == null ? "0" : t.toFixed(6))
        .replaceAll("{frame}", String(frame ?? 0))
        .replaceAll("{out}", out);
      const r = spawnSync(cmd, { shell: true, stdio: ["ignore", "ignore", "pipe"] });
      if (r.status !== 0)
        die("renderer failed at seed " + seed + (frame != null ? " frame " + frame : "") +
          ":\n  " + cmd + "\n" + (r.stderr ? r.stderr.toString().slice(0, 400) : ""), 3);
      if (!existsSync(out)) die("renderer did not write " + out, 3);
      const img = decodeImageFile(out);
      try { unlinkSync(out); } catch {}
      return { data: img.data, size: img.w };
    };
    if (temporal) return { label: opts.cmd, renderFrame: (seed, t, frame) => runOnce(seed, t, frame) };
    return { label: opts.cmd, render: (seed) => runOnce(seed, null, null) };
  }
  die("unknown adapter '" + adapter + "' (expected pixels | canvas | exec)");
}
function coerceRgba(arr, size) {
  const need = size * size * 4;
  if (!arr || typeof arr.length !== "number" || arr.length !== need)
    die("generator returned " + (arr ? arr.length : "nothing") + " bytes, expected " + need + " (RGBA " + size + "×" + size + ")");
  return arr instanceof Uint8ClampedArray ? arr : new Uint8ClampedArray(arr);
}

/* ---------------- temporal feature extraction ---------------- */
function temporalFeatures(frames, S) {
  // frames: array of {vec, grid} per frame (already extracted)
  const T = frames.length;
  const base = new Array(22).fill(0);
  frames.forEach((f) => f.vec.forEach((v, j) => (base[j] += v / T)));
  const meanLPerFrame = frames.map((f) => f.vec[0]);
  const motion = [];
  const chromaFlux = [];
  const n = GRID * GRID;
  for (let t = 1; t < T; t++) {
    const A = frames[t - 1].grid, B = frames[t].grid;
    let dl = 0, dc = 0;
    for (let i = 0; i < n; i++) {
      dl += Math.abs(B.Lg[i] - A.Lg[i]);
      dc += Math.hypot(B.Ag[i] - A.Ag[i], B.Bg[i] - A.Bg[i]);
    }
    motion.push(dl / n);
    chromaFlux.push(dc / n);
  }
  return {
    base,
    temporal: [mean(motion), std(motion), std(meanLPerFrame), mean(chromaFlux)],
  };
}

/* ---------------- survey core ---------------- */
async function surveyField(opts) {
  const ad = await makeAdapter(opts);
  const n = opts.seeds, from = opts.from, T = opts.frames;
  const feats = [], binsAll = [], seeds = [], tempFeats = [];
  const thumbs = opts.atlas ? [] : null;
  const tty = process.stderr.isTTY && !opts.quiet;
  for (let i = 0; i < n; i++) {
    const seed = from + i;
    if (opts.temporal) {
      const perFrame = [];
      let lastData = null, lastSize = 0;
      for (let f = 0; f < T; f++) {
        const t = f / T;
        const r = ad.renderFrame(seed, t, f);
        perFrame.push(extractFeatures(r.data, r.size));
        lastData = r.data; lastSize = r.size;
      }
      const tf = temporalFeatures(perFrame, lastSize);
      feats.push(tf.base);
      tempFeats.push(tf.temporal);
      binsAll.push(perFrame[Math.floor(T / 2)].bins);
      if (thumbs) thumbs.push(downscale(lastData, lastSize, 64));
    } else {
      const r = ad.render(seed);
      const f = extractFeatures(r.data, r.size);
      feats.push(f.vec);
      binsAll.push(f.bins);
      if (thumbs) thumbs.push(downscale(r.data, r.size, 64));
    }
    seeds.push(seed);
    if (tty) process.stderr.write("\r  surveying " + (i + 1) + "/" + n + " ");
  }
  if (tty) process.stderr.write("\r" + " ".repeat(30) + "\r");

  const allFeats = opts.temporal ? feats.map((f, i) => f.concat(tempFeats[i])) : feats;
  const { Z, means, stds } = standardize(allFeats);
  const k = n >= 150 ? 5 : n >= 70 ? 4 : 3;
  const { labels, centers } = kmeans(Z, k, 999);
  const rarity = rarityScores(Z);
  const proj = pca2(Z);

  // spectrum
  const agg = { w: new Array(12).fill(0), L: new Array(12).fill(0), A: new Array(12).fill(0), B: new Array(12).fill(0) };
  binsAll.forEach((b) => { for (let i = 0; i < 12; i++) { agg.w[i] += b.w[i]; agg.L[i] += b.L[i]; agg.A[i] += b.A[i]; agg.B[i] += b.B[i]; } });
  const totW = agg.w.reduce((s, x) => s + x, 0) || 1;
  const spectrum = [];
  for (let i = 0; i < 12; i++) {
    if (agg.w[i] / totW < 0.006) continue;
    const L = Math.max(0.3, Math.min(0.85, agg.L[i] / agg.w[i]));
    const a = (agg.A[i] / agg.w[i]) * 1.25, b = (agg.B[i] / agg.w[i]) * 1.25;
    spectrum.push({ w: agg.w[i] / totW, hex: rgbHex(oklabToRgb(L, a, b)) });
  }

  // cluster info
  const clusterInfo = [];
  for (let c = 0; c < k; c++) {
    const cw = new Array(12).fill(0), cL = new Array(12).fill(0), cA = new Array(12).fill(0), cB = new Array(12).fill(0);
    let cnt = 0;
    binsAll.forEach((b, i) => {
      if (labels[i] !== c) return;
      cnt++;
      for (let j = 0; j < 12; j++) { cw[j] += b.w[j]; cL[j] += b.L[j]; cA[j] += b.A[j]; cB[j] += b.B[j]; }
    });
    let bi = 0;
    cw.forEach((w2, j) => { if (w2 > cw[bi]) bi = j; });
    const hex = cw[bi] > 1e-6
      ? rgbHex(oklabToRgb(
        Math.max(0.32, Math.min(0.85, cL[bi] / cw[bi])),
        (cA[bi] / cw[bi]) * 1.3, (cB[bi] / cw[bi]) * 1.3))
      : "#8a8a8a";
    const zc = centers[c];
    const words = describeZ(zc, opts.temporal).slice(0, 2);
    clusterInfo.push({ hex, words, count: cnt, share: cnt / n });
  }

  const baseQ = FEAT_NAMES.map((_, j) => quantiles(feats.map((f) => f[j]), 21));
  const baseM = FEAT_NAMES.map((_, j) => mean(feats.map((f) => f[j])));
  const baseS = FEAT_NAMES.map((_, j) => std(feats.map((f) => f[j])));

  const sig = {
    tool: "driftglass", version: 2, source: "cli",
    generator: ad.label, adapter: opts.adapter,
    ts: Date.now(), n, seedBase: from, size: opts.size,
    featNames: FEAT_NAMES,
    quantiles: baseQ.map((q) => q.map(round4)),
    means: baseM.map(round4), stds: baseS.map(round4),
    occupancy: clusterInfo.map((c) => Math.round(c.share * 1000) / 1000),
    spectrum: spectrum.map((s) => ({ w: Math.round(s.w * 1000) / 1000, hex: s.hex })),
    perSeed: Object.fromEntries(seeds.map((s, i) => [s, allFeats[i].map(round3)])),
  };
  if (opts.temporal) {
    sig.temporal = {
      frames: T,
      featNames: TEMPORAL_NAMES,
      quantiles: TEMPORAL_NAMES.map((_, j) => quantiles(tempFeats.map((f) => f[j]), 21).map(round4)),
      means: TEMPORAL_NAMES.map((_, j) => round4(mean(tempFeats.map((f) => f[j])))),
      stds: TEMPORAL_NAMES.map((_, j) => round4(std(tempFeats.map((f) => f[j])))),
    };
  }
  return { sig, seeds, allFeats, Z, labels, k, rarity, proj, clusterInfo, spectrum, thumbs };
}
const round4 = (v) => Math.round(v * 10000) / 10000;
const round3 = (v) => Math.round(v * 1000) / 1000;

function describeZ(zvec, temporal) {
  const words = [];
  const order = zvec.slice(0, 10).map((z, j) => ({ j, z, t: false }));
  if (temporal && zvec.length >= 26)
    for (let j = 0; j < 4; j++) order.push({ j, z: zvec[22 + j], t: true });
  order.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
  for (const o of order) {
    if (Math.abs(o.z) <= 0.45) break;
    const table = o.t ? TEMPORAL_WORDS : FEAT_WORDS;
    words.push(o.z >= 0 ? table[o.j][0] : table[o.j][1]);
  }
  return words;
}

/* ---------------- drift core ---------------- */
function driftReport(oldSig, newSig) {
  if (!oldSig.quantiles || !newSig.quantiles) die("not a driftglass signature (missing quantiles)");
  const rows = [];
  let total = 0, count = 0, peak = 0;
  const nBase = Math.min(oldSig.featNames.length, newSig.featNames.length);
  for (let j = 0; j < nBase; j++) {
    const qO = oldSig.quantiles[j], qC = newSig.quantiles[j];
    let Wd = 0;
    for (let i = 0; i < 21; i++) Wd += Math.abs(qO[i] - qC[i]) / 21;
    const span = Math.abs(qO[19] - qO[1]) + 1e-6;
    const nw = Wd / span;
    const w = j < 10 ? 1 : 1 / 3; // hue bins individually noisy — weight the palette as a whole
    total += Math.min(nw, 1.5) * w; count += w;
    if (j < 10) {
      peak = Math.max(peak, nw);
      const dz = (newSig.means[j] - oldSig.means[j]) / (oldSig.stds[j] || 1);
      rows.push({ name: FEAT_NAMES[j], nw, dz, phrase: dz >= 0 ? FEAT_WORDS[j][0] : FEAT_WORDS[j][1] });
    }
  }
  let tRows = null;
  if (oldSig.temporal && newSig.temporal) {
    tRows = [];
    for (let j = 0; j < 4; j++) {
      const qO = oldSig.temporal.quantiles[j], qC = newSig.temporal.quantiles[j];
      let Wd = 0;
      for (let i = 0; i < 21; i++) Wd += Math.abs(qO[i] - qC[i]) / 21;
      const span = Math.abs(qO[19] - qO[1]) + 1e-6;
      const nw = Wd / span;
      total += Math.min(nw, 1.5); count++;
      peak = Math.max(peak, nw);
      const dz = (newSig.temporal.means[j] - oldSig.temporal.means[j]) / (oldSig.temporal.stds[j] || 1);
      tRows.push({ name: TEMPORAL_NAMES[j], nw, dz, phrase: dz >= 0 ? TEMPORAL_WORDS[j][0] : TEMPORAL_WORDS[j][1] });
    }
  } else if (!!oldSig.temporal !== !!newSig.temporal) {
    warn("one signature is temporal and the other is not — comparing base features only");
  }
  const score = total / count;
  rows.sort((a, b) => b.nw - a.nw);

  // matched seeds if both carry perSeed
  let matched = null;
  if (oldSig.perSeed && newSig.perSeed) {
    const shared = Object.keys(newSig.perSeed).filter((s) => oldSig.perSeed[s]);
    matched = shared.map((s) => {
      const a = oldSig.perSeed[s], b = newSig.perSeed[s];
      let d = 0;
      const m = Math.min(a.length, b.length);
      for (let j = 0; j < m; j++) {
        const sd = j < 22 ? (oldSig.stds[j] || 1) : ((oldSig.temporal && oldSig.temporal.stds[j - 22]) || 1);
        const z = (b[j] - a[j]) / sd;
        d += z * z;
      }
      return { seed: s, d: Math.sqrt(d) };
    }).sort((a, b) => b.d - a.d);
  }
  return { score, peak, rows: rows.slice(0, 8), tRows, matched };
}
function verdictFor(score) {
  if (score < 0.035) return { t: "HELD", d: "Statistically indistinguishable. The distribution held." };
  if (score < 0.09) return { t: "COSMETIC DRIFT", d: "Same species, new weather." };
  if (score < 0.2) return { t: "STYLISTIC SHIFT", d: "The field has moved. Review before you ship." };
  return { t: "DIFFERENT SPECIES", d: "This is arguably a new work." };
}

/* ---------------- atlas PNG composer ---------------- */
function downscale(rgba, S, T2) {
  const out = new Uint8ClampedArray(T2 * T2 * 4);
  const f = S / T2;
  for (let y = 0; y < T2; y++)
    for (let x = 0; x < T2; x++) {
      const x0 = Math.floor(x * f), x1 = Math.max(x0 + 1, Math.floor((x + 1) * f));
      const y0 = Math.floor(y * f), y1 = Math.max(y0 + 1, Math.floor((y + 1) * f));
      let r = 0, g = 0, b = 0, cnt = 0;
      for (let yy = y0; yy < y1; yy++)
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * S + xx) * 4;
          r += rgba[i]; g += rgba[i + 1]; b += rgba[i + 2]; cnt++;
        }
      const o = (y * T2 + x) * 4;
      out[o] = r / cnt; out[o + 1] = g / cnt; out[o + 2] = b / cnt; out[o + 3] = 255;
    }
  return out;
}
const hexRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
function composeAtlas(field, path) {
  const { proj, thumbs, labels, clusterInfo, spectrum } = field;
  const n = thumbs.length;
  const TH = 64, PAD = 4, CELL = TH + PAD * 2;
  const G = Math.ceil(Math.sqrt(n) * 1.18);
  const Wpx = G * CELL + PAD * 2, TOP = 14, Hpx = G * CELL + PAD * 2 + TOP;
  const img = new Uint8ClampedArray(Wpx * Hpx * 4);
  const bg = hexRgb("#12141c");
  for (let i = 0; i < Wpx * Hpx; i++) { img[i * 4] = bg[0]; img[i * 4 + 1] = bg[1]; img[i * 4 + 2] = bg[2]; img[i * 4 + 3] = 255; }
  // spectrum strip
  let sx = 0;
  for (const s of spectrum) {
    const w = Math.round(s.w * Wpx);
    const [r, g, b] = hexRgb(s.hex);
    for (let y = 0; y < TOP - 4; y++)
      for (let x = sx; x < Math.min(Wpx, sx + w); x++) {
        const o = (y * Wpx + x) * 4;
        img[o] = r; img[o + 1] = g; img[o + 2] = b;
      }
    sx += w;
  }
  // place by PCA position, snap to grid, resolve collisions by spiral search
  const xs = proj.map((p) => p[0]), ys = proj.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const taken = new Set();
  const cellOf = (i) => {
    let cx = Math.round(((proj[i][0] - x0) / (x1 - x0 + 1e-9)) * (G - 1));
    let cy = Math.round(((proj[i][1] - y0) / (y1 - y0 + 1e-9)) * (G - 1));
    if (!taken.has(cy * G + cx)) return [cx, cy];
    for (let r = 1; r < G; r++)
      for (let dy = -r; dy <= r; dy++)
        for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          const nx = cx + dx, ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= G || ny >= G) continue;
          if (!taken.has(ny * G + nx)) return [nx, ny];
        }
    return [cx, cy];
  };
  for (let i = 0; i < n; i++) {
    const [cx, cy] = cellOf(i);
    taken.add(cy * G + cx);
    const px = PAD + cx * CELL + PAD, py = TOP + PAD + cy * CELL + PAD;
    const bc = hexRgb(clusterInfo[labels[i]].hex);
    for (let y = -2; y < TH + 2; y++)
      for (let x = -2; x < TH + 2; x++) {
        const inThumb = x >= 0 && y >= 0 && x < TH && y < TH;
        const o = ((py + y) * Wpx + (px + x)) * 4;
        if (o < 0 || o >= img.length) continue;
        if (inThumb) {
          const s = (y * TH + x) * 4;
          img[o] = thumbs[i][s]; img[o + 1] = thumbs[i][s + 1]; img[o + 2] = thumbs[i][s + 2];
        } else {
          img[o] = bc[0]; img[o + 1] = bc[1]; img[o + 2] = bc[2];
        }
      }
  }
  writeFileSync(path, encodePng(img, Wpx, Hpx));
}

/* ---------------- terminal presentation ---------------- */
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (hex, txt, bgMode) => {
  if (!useColor) return txt;
  const [r, g, b] = hexRgb(hex);
  return "\x1b[" + (bgMode ? 48 : 38) + ";2;" + r + ";" + g + ";" + b + "m" + txt + "\x1b[0m";
};
const BRASS = "#c8a96a", DIM = "#9a9688", INK = "#e9e6dd", BAD = "#c96a5f";
const dim = (t) => paint(DIM, t);
const brass = (t) => paint(BRASS, t);

function printSpectrum(spectrum) {
  if (!useColor) {
    console.log("  " + spectrum.map((s) => s.hex + " " + Math.round(s.w * 100) + "%").join("  "));
    return;
  }
  const total = 46;
  let line = "";
  for (const s of spectrum) {
    const w = Math.max(1, Math.round(s.w * total));
    line += paint(s.hex, " ".repeat(w), true);
  }
  console.log("  " + line);
}
function printSurvey(field, opts) {
  const { sig, clusterInfo, rarity, seeds } = field;
  console.log("");
  console.log("  " + paint(INK, "DRIFTGLASS") + dim(" · survey"));
  console.log("  " + dim(sig.generator));
  console.log("  " + dim(sig.n + " seeds from #" + sig.seedBase + " · " + opts.size + "px" +
    (opts.temporal ? " · " + opts.frames + " frames/seed" : "")));
  console.log("");
  console.log("  " + dim("emission spectrum of the work"));
  printSpectrum(field.spectrum);
  console.log("");
  console.log("  " + dim("modes of the field"));
  for (const c of [...clusterInfo].sort((a, b) => b.share - a.share)) {
    const bar = paint(c.hex, "▇".repeat(Math.max(1, Math.round(c.share * 24))));
    const pct = String(Math.round(c.share * 100)).padStart(3) + "%";
    const words = c.words.length ? c.words.join(", ") : "the baseline temperament";
    console.log("  " + bar + " " + pct + dim("  " + words + (c.share < 0.1 ? " · a rare mode" : "")));
  }
  console.log("");
  const ranked = rarity.map((r, i) => ({ r, i })).sort((a, b) => b.r - a.r).slice(0, 6);
  console.log("  " + dim("rarest dreams  ") +
    ranked.map((o) => brass("#" + seeds[o.i]) + dim(" (" + o.r.toFixed(1) + "σ)")).join("  "));
  console.log("");
}
function printDrift(rep, oldName, newName) {
  const v = verdictFor(rep.score);
  console.log("");
  console.log("  " + paint(rep.score < 0.09 ? BRASS : BAD, v.t) +
    dim("  drift " + rep.score.toFixed(3) + " · peak " + rep.peak.toFixed(3) + "  ·  " + v.d));
  console.log("  " + dim(oldName + "  →  " + newName));
  console.log("");
  const allRows = rep.tRows ? rep.rows.concat(rep.tRows).sort((a, b) => b.nw - a.nw).slice(0, 10) : rep.rows;
  for (const r of allRows) {
    const bar = "▮".repeat(Math.min(26, Math.max(1, Math.round(r.nw * 60))));
    const moved = Math.abs(r.dz) > 0.08;
    console.log("  " + dim(r.name.padEnd(17)) +
      paint(moved ? BRASS : "#5a564a", bar).padEnd(useColor ? 46 : 27) +
      (moved ? " " + r.phrase + dim(" (" + (r.dz > 0 ? "+" : "") + r.dz.toFixed(2) + "σ)") : dim(" held steady")));
  }
  if (rep.matched && rep.matched.length) {
    const top = rep.matched.slice(0, 5);
    console.log("");
    console.log("  " + dim("most-changed seeds  ") +
      top.map((m) => brass("#" + m.seed) + dim(" Δ" + m.d.toFixed(1) + "σ")).join("  "));
    console.log("  " + dim(rep.matched.length + " matched seeds compared point-for-point"));
  }
  console.log("");
}

/* ---------------- CLI ---------------- */
function die(msg, code) { console.error("\ndriftglass: " + msg + "\n"); process.exit(code ?? 2); }
function warn(msg) { console.error("driftglass: " + msg); }

const HELP = `
  DRIFTGLASS · headless harness — an instrument for distributional authorship
  A generative artwork is a probability distribution. Survey it, sign it,
  and protect it in CI.

  usage
    driftglass survey  --adapter <pixels|canvas|exec> [adapter opts] [opts]
    driftglass drift   <old.driftglass.json> <new.driftglass.json>
    driftglass drift   <baseline.driftglass.json> --adapter ... (live survey vs baseline)
    driftglass verify  <signature.driftglass.json> --adapter ... [--tolerance 0.09]

  adapters
    pixels   --module ./gen.mjs      export function pixels(rng, size) -> RGBA array
    canvas   --module ./gen.mjs      export function draw(ctx, rng, size)   (needs: npm i canvas)
    exec     --cmd "render {seed} {size} {out}"   any renderer that writes a PNG/PPM per seed

  temporal (motion) surveys
    add --temporal --frames 12
    pixels: export function frame(rng, size, t)     canvas: export function drawFrame(ctx, rng, size, t)
    exec:   {t} and {frame} placeholders available; one image per frame

  options
    --seeds N        seeds to sample (default 160)
    --from S         first seed (default 1)
    --size PX        render/analysis resolution (default 100)
    --out FILE       write signature json (default: <name>.driftglass.json)
    --atlas FILE     also compose an atlas contact-sheet PNG, laid out perceptually
    --tolerance X        verify threshold on mean drift (default 0.09 = cosmetic-drift line)
    --peak-tolerance X   verify threshold on worst single feature (default 0.30)
    --json           machine-readable output
    --quiet          no progress

  exit codes: 0 ok · 1 verify failed · 2 usage · 3 renderer error

  determinism contract: same seed must always produce the same output.
  rng() passed to your module is seeded per-seed and is your only randomness.
  signatures are compatible with the DriftGlass browser instrument.
`;

function parseArgs(argv) {
  const o = {
    _: [], adapter: null, module: null, cmd: null,
    seeds: 160, from: 1, size: 100, frames: 12,
    out: null, atlas: null, temporal: false, json: false, quiet: false,
    tolerance: 0.09, peakTolerance: 0.30,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--adapter") o.adapter = argv[++i];
    else if (a === "--module") o.module = argv[++i];
    else if (a === "--cmd") o.cmd = argv[++i];
    else if (a === "--seeds") o.seeds = parseInt(argv[++i]);
    else if (a === "--from") o.from = parseInt(argv[++i]);
    else if (a === "--size") o.size = parseInt(argv[++i]);
    else if (a === "--frames") o.frames = parseInt(argv[++i]);
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--atlas") o.atlas = argv[++i];
    else if (a === "--tolerance") o.tolerance = parseFloat(argv[++i]);
    else if (a === "--peak-tolerance") o.peakTolerance = parseFloat(argv[++i]);
    else if (a === "--temporal") o.temporal = true;
    else if (a === "--json") o.json = true;
    else if (a === "--quiet") o.quiet = true;
    else if (a === "--help" || a === "-h") { console.log(HELP); process.exit(0); }
    else if (a.startsWith("--")) die("unknown option " + a);
    else o._.push(a);
  }
  return o;
}
const loadSig = (p) => {
  if (!existsSync(p)) die("no such file: " + p);
  const s = JSON.parse(readFileSync(p, "utf8"));
  if (s.tool !== "driftglass" && s.tool !== "fieldglass") die(p + " is not a driftglass signature");
  return s;
};
const defaultOutName = (o) => {
  const base = o.module ? o.module.replace(/^.*\//, "").replace(/\.[^.]+$/, "") : "field";
  return base + ".driftglass.json";
};

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "help") { console.log(HELP); process.exit(cmd ? 0 : 2); }
  const o = parseArgs(rest);

  if (cmd === "survey") {
    if (!o.adapter) die("survey needs --adapter (pixels | canvas | exec). See --help.");
    const field = await surveyField(o);
    const out = o.out || defaultOutName(o);
    writeFileSync(out, JSON.stringify(field.sig));
    if (o.atlas) composeAtlas(field, o.atlas);
    if (o.json) console.log(JSON.stringify({ signature: out, atlas: o.atlas || null, ...summary(field) }));
    else {
      printSurvey(field, o);
      console.log("  " + dim("signature → ") + brass(out) + (o.atlas ? dim("   atlas → ") + brass(o.atlas) : ""));
      console.log("");
    }
    return;
  }

  if (cmd === "drift") {
    if (o._.length === 2) {
      const A = loadSig(o._[0]), B = loadSig(o._[1]);
      const rep = driftReport(A, B);
      if (o.json) console.log(JSON.stringify({ score: rep.score, peak: rep.peak, verdict: verdictFor(rep.score).t, rows: rep.rows, temporal: rep.tRows }));
      else printDrift(rep, o._[0], o._[1]);
      return;
    }
    if (o._.length === 1 && o.adapter) {
      const A = loadSig(o._[0]);
      if (A.temporal && !o.temporal) { o.temporal = true; o.frames = A.temporal.frames; }
      const field = await surveyField(o);
      const rep = driftReport(A, field.sig);
      if (o.json) console.log(JSON.stringify({ score: rep.score, peak: rep.peak, verdict: verdictFor(rep.score).t, rows: rep.rows, temporal: rep.tRows }));
      else printDrift(rep, o._[0], "live survey");
      return;
    }
    die("drift needs two signature files, or one file plus --adapter for a live survey");
  }

  if (cmd === "verify") {
    if (o._.length !== 1 || !o.adapter) die("verify needs a signature file and --adapter. See --help.");
    const A = loadSig(o._[0]);
    if (A.temporal && !o.temporal) { o.temporal = true; o.frames = A.temporal.frames; }
    if (A.n && !rest.includes("--seeds")) o.seeds = A.n;
    if (A.seedBase && !rest.includes("--from")) o.from = A.seedBase;
    if (A.size && !rest.includes("--size")) o.size = A.size;
    const field = await surveyField(o);
    const rep = driftReport(A, field.sig);
    const pass = rep.score <= o.tolerance && rep.peak <= o.peakTolerance;
    if (o.json) console.log(JSON.stringify({ pass, score: rep.score, peak: rep.peak, tolerance: o.tolerance, peakTolerance: o.peakTolerance, verdict: verdictFor(rep.score).t }));
    else {
      printDrift(rep, o._[0], "candidate implementation");
      console.log("  " + (pass
        ? brass("VERIFY PASS") + dim("  drift " + rep.score.toFixed(3) + " ≤ " + o.tolerance + ", peak " + rep.peak.toFixed(3) + " ≤ " + o.peakTolerance + " — same work.")
        : paint(BAD, "VERIFY FAIL") + dim("  drift " + rep.score.toFixed(3) + " (tol " + o.tolerance + "), peak " + rep.peak.toFixed(3) + " (tol " + o.peakTolerance + ") — the field has moved.")));
      console.log("");
    }
    process.exit(pass ? 0 : 1);
  }

  die("unknown command '" + cmd + "'. See --help.");
}
function summary(field) {
  return {
    n: field.sig.n,
    modes: field.clusterInfo.map((c) => ({ share: Math.round(c.share * 1000) / 1000, words: c.words })),
    rarest: field.rarity.map((r, i) => ({ seed: field.seeds[i], r })).sort((a, b) => b.r - a.r).slice(0, 5)
      .map((o) => ({ seed: o.seed, sigma: Math.round(o.r * 100) / 100 })),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => die(String(e && e.stack || e), 3));
}
