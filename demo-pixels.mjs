/* Demo generator for the DriftGlass pixels adapter.
   Contract: export function pixels(rng, size) -> RGBA array (size*size*4).
   rng() is the only source of randomness; deterministic per seed. */

const PALS = [
  [[11, 14, 20], [232, 227, 213], [217, 95, 43], [58, 110, 165], [201, 162, 39]],
  [[16, 16, 20], [242, 242, 240], [123, 211, 137], [46, 111, 94], [183, 227, 204]],
  [[20, 11, 20], [239, 230, 247], [179, 102, 217], [91, 42, 134], [227, 184, 255]],
  [[14, 17, 22], [219, 233, 244], [74, 163, 223], [27, 73, 101], [154, 209, 212]],
  [[21, 19, 16], [244, 237, 224], [224, 87, 79], [140, 47, 57], [242, 181, 160]],
];

function put(img, size, x, y, c, a) {
  x |= 0; y |= 0;
  if (x < 0 || y < 0 || x >= size || y >= size) return;
  const i = (y * size + x) * 4;
  img[i] = img[i] * (1 - a) + c[0] * a;
  img[i + 1] = img[i + 1] * (1 - a) + c[1] * a;
  img[i + 2] = img[i + 2] * (1 - a) + c[2] * a;
  img[i + 3] = 255;
}
function disc(img, size, cx, cy, r, c, a) {
  for (let y = -r; y <= r; y++)
    for (let x = -r; x <= r; x++)
      if (x * x + y * y <= r * r) put(img, size, cx + x, cy + y, c, a);
}

export function pixels(rng, size) {
  const img = new Uint8ClampedArray(size * size * 4);
  // modes: flow 78% / burst 14% / void 8% (a rare dream)
  const roll = rng();
  const mode = roll < 0.78 ? 0 : roll < 0.92 ? 1 : 2;
  const pal = PALS[Math.floor(rng() * PALS.length)];

  for (let i = 0; i < size * size; i++) {
    img[i * 4] = pal[0][0]; img[i * 4 + 1] = pal[0][1];
    img[i * 4 + 2] = pal[0][2]; img[i * 4 + 3] = 255;
  }

  const cx = size / 2, cy = size / 2;
  const k1 = 1 + Math.floor(rng() * 5);
  const k2 = 1 + Math.floor(rng() * 4);
  const tw = (rng() * 2 - 1) * 2.2;
  const N = mode === 2 ? 220 : mode === 1 ? 800 : 2000;

  for (let i = 0; i < N; i++) {
    const a0 = rng() * Math.PI * 2;
    const r0 = (mode === 1 ? Math.sqrt(rng()) : rng()) * size * 0.48;
    let x = cx + Math.cos(a0) * r0, y = cy + Math.sin(a0) * r0;
    const col = pal[1 + Math.floor(rng() * 4)];
    const alpha = mode === 2 ? 0.9 : 0.55;
    const steps = mode === 1 ? 5 : 15;
    const rad = mode === 2 ? Math.max(1, size * 0.012) : Math.max(1, size * 0.005);
    for (let s = 0; s < steps; s++) {
      const dx = x - cx, dy = y - cy;
      const f = Math.atan2(dy, dx) * k1 + (Math.hypot(dx, dy) / size) * 6.28 * k2 + tw;
      x += Math.cos(f) * size * 0.02;
      y += Math.sin(f) * size * 0.02;
      disc(img, size, x, y, rad, col, alpha);
    }
  }
  return img;
}
