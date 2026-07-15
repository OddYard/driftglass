/* Temporal demo for DriftGlass.
   Contract: export function frame(rng, size, t) -> RGBA array, t in [0,1).
   IMPORTANT: consume rng() the same way regardless of t, so the seed's
   identity (palette, layout, speed) is stable across frames. */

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

export function frame(rng, size, t) {
  const img = new Uint8ClampedArray(size * size * 4);
  // seed identity — drawn once, before any t-dependent work
  const calm = rng() < 0.7;              // 70% calm drift / 30% frantic
  const speed = calm ? 0.4 + rng() * 0.5 : 2.0 + rng() * 2.5;
  const hueA = [40 + rng() * 60, 90 + rng() * 60, 30 + rng() * 40];
  const hueB = [180 + rng() * 60, 120 + rng() * 80, 200 + rng() * 55];
  const nOrbs = 3 + Math.floor(rng() * 5);
  const orbs = [];
  for (let i = 0; i < nOrbs; i++) {
    orbs.push({
      r: size * (0.12 + rng() * 0.3),
      ph: rng() * Math.PI * 2,
      sz: Math.max(2, size * (0.03 + rng() * 0.05)),
      dir: rng() < 0.5 ? 1 : -1,
    });
  }
  const stripePh = rng() * Math.PI * 2;

  // background: drifting horizontal bands
  for (let y = 0; y < size; y++) {
    const v = 0.5 + 0.5 * Math.sin((y / size) * 12.0 + stripePh + t * Math.PI * 2 * speed);
    const c = [
      hueA[0] * (1 - v) + hueB[0] * v * 0.3,
      hueA[1] * (1 - v) + hueB[1] * v * 0.3,
      hueA[2] * (1 - v) + hueB[2] * v * 0.3,
    ];
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      img[i] = c[0] * 0.25; img[i + 1] = c[1] * 0.25; img[i + 2] = c[2] * 0.25; img[i + 3] = 255;
    }
  }
  // orbiting bodies (loop-periodic in t)
  const cx = size / 2, cy = size / 2;
  for (const o of orbs) {
    const a = o.ph + o.dir * t * Math.PI * 2 * Math.max(1, Math.round(speed));
    disc(img, size, cx + Math.cos(a) * o.r, cy + Math.sin(a) * o.r, o.sz, hueB, 0.85);
    disc(img, size, cx + Math.cos(a) * o.r, cy + Math.sin(a) * o.r, Math.max(1, o.sz * 0.4), hueA, 0.9);
  }
  return img;
}
