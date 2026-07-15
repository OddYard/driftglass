/* Canvas demo — identical contract to the DriftGlass browser instrument:
   export function draw(ctx, rng, size). Needs: npm i canvas */
export function draw(ctx, rng, size) {
  const roll = rng();
  const mode = roll < 0.78 ? 0 : roll < 0.92 ? 1 : 2;
  const PALS = [
    ["#0b0e14", "#e8e3d5", "#d95f2b", "#3a6ea5", "#c9a227"],
    ["#101014", "#f2f2f0", "#7bd389", "#2e6f5e", "#b7e3cc"],
    ["#140b14", "#efe6f7", "#b366d9", "#5b2a86", "#e3b8ff"],
  ];
  const pal = PALS[Math.floor(rng() * PALS.length)];
  ctx.fillStyle = pal[0];
  ctx.fillRect(0, 0, size, size);
  const cx = size / 2, cy = size / 2;
  const k1 = 1 + Math.floor(rng() * 5);
  const tw = (rng() * 2 - 1) * 2.2;
  const N = mode === 2 ? 240 : mode === 1 ? 850 : 2100;
  for (let i = 0; i < N; i++) {
    const a0 = rng() * Math.PI * 2;
    const r0 = rng() * size * 0.48;
    let x = cx + Math.cos(a0) * r0, y = cy + Math.sin(a0) * r0;
    ctx.strokeStyle = pal[1 + Math.floor(rng() * 4)];
    ctx.globalAlpha = mode === 2 ? 0.9 : 0.5;
    ctx.lineWidth = Math.max(1, size * 0.007);
    ctx.beginPath();
    ctx.moveTo(x, y);
    for (let s = 0; s < 12; s++) {
      const f = Math.atan2(y - cy, x - cx) * k1 + (Math.hypot(x - cx, y - cy) / size) * 6.28 + tw;
      x += Math.cos(f) * size * 0.022;
      y += Math.sin(f) * size * 0.022;
      ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}
