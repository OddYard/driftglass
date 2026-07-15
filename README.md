# DriftGlass · headless harness

**An instrument for distributional authorship.**

A generative artwork is a probability distribution wearing one sample as a mask. Every tool the medium has — editors, version control, marketplaces, critique — operates on individual images, but the artist authored the *field*: the space of everything the system can produce. DriftGlass surveys that field, maps it, signs it, and protects it — including in CI, where `driftglass verify` fails the build if a refactor or a port no longer feels like the piece.

Zero dependencies. Node ≥ 18. One file: `driftglass.mjs`.
Signatures are compatible with the DriftGlass browser instrument (same 22 perceptual features, same quantile scheme), so a signature exported from the browser can gate a headless pipeline and vice versa.

## Quick start

```bash
node driftglass.mjs survey --adapter pixels --module ./demo-pixels.mjs \
  --seeds 160 --out base.driftglass.json --atlas atlas.png
```

You get a terminal report (the work's emission spectrum, its modes with plain-language descriptions, its rarest seeds), a portable signature file, and a contact-sheet PNG laid out *perceptually* — similar outputs are neighbors, so the system's temperaments appear as geography.

![Perceptual atlas — 120 seeds of the demo system; the dark cluster is a rare mode](atlas-demo.png)

Then edit your generator and ask what you did to the whole field:

```bash
node driftglass.mjs drift base.driftglass.json --adapter pixels --module ./gen.mjs
```

```
STYLISTIC SHIFT  drift 0.152 · peak 0.428 · The field has moved. Review before you ship.

fine texture   ▮▮▮▮▮▮▮▮▮▮▮▮▮▮▮▮  finer grain (+1.25σ)
contrast       ▮▮▮▮▮▮▮▮▮▮▮▮      higher contrast (+1.09σ)
edge density   ▮▮▮▮▮▮▮▮▮▮        busier linework (+0.93σ)
...
most-changed seeds  #32 Δ10.0σ  #105 Δ9.6σ  #18 Δ9.5σ
```

You cannot unit-test beauty. You can regression-test it.

## Adapters

Every adapter answers one question: given a seed, what does the work look like?

**pixels** — zero-dependency, pure function. Your module exports:
```js
export function pixels(rng, size) { /* return RGBA array, length size*size*4 */ }
```

**canvas** — same contract as the DriftGlass browser instrument (`npm i canvas` first):
```js
export function draw(ctx, rng, size) { /* Canvas 2D */ }
```

**exec** — the universal adapter. Any renderer you can script — TouchDesigner, Processing, openFrameworks, a GLSL pipeline, a Python script — qualifies if it can write one PNG (8-bit, non-interlaced, gray/RGB/RGBA) or P6 PPM per seed:
```bash
node driftglass.mjs survey --adapter exec \
  --cmd "python render.py --seed {seed} --size {size} --out {out}"
```
Placeholders: `{seed}` `{size}` `{out}`, plus `{t}` and `{frame}` for temporal surveys.

**The determinism contract.** Same seed must always produce the same output. The `rng()` handed to pixel/canvas modules is seeded per-seed and must be your only randomness. External renderers own their own seeding — matched-seed comparisons remain valid as long as both versions map seed → randomness the same way.

## Cross-renderer verification

This is the port-integrity story. Survey the original implementation, ship the signature with the work, then verify any future implementation against it:

```bash
# original (say, browser/Three.js — or export the signature from the browser instrument)
node driftglass.mjs survey --adapter canvas --module ./original.mjs --out work.driftglass.json

# the port (say, a TouchDesigner network scripted to render seed → PNG)
node driftglass.mjs verify work.driftglass.json \
  --adapter exec --cmd "td-render.sh {seed} {size} {out}"
```

Exit 0: same distribution, same work. Exit 1: the field moved — with a report naming how. In validation here, an external renderer round-tripping through PNG encode/decode measured **drift 0.000** against the in-process pipeline.

## Temporal surveys (motion)

```bash
node driftglass.mjs survey --adapter pixels --module ./anim.mjs --temporal --frames 24
```

Modules export `frame(rng, size, t)` (pixels) or `drawFrame(ctx, rng, size, t)` (canvas), with `t ∈ [0,1)`. Draw all seed-identity randomness *before* using `t`, so a seed keeps its identity across frames. Adds four features: motion energy, motion roughness, flicker, chroma flux.

**Sampling honesty:** like any sampling instrument, motion faster than `frames/2` cycles per loop aliases. If your work has fast periodic motion, raise `--frames` until the report stabilizes. (Found empirically: a speed change invisible at 10 frames registered correctly at 24.)

## Commands

```
survey  --adapter <pixels|canvas|exec> [--module F | --cmd S]
        [--seeds 160] [--from 1] [--size 100] [--temporal --frames 12]
        [--out sig.driftglass.json] [--atlas atlas.png] [--json] [--quiet]

drift   old.driftglass.json new.driftglass.json
drift   baseline.driftglass.json --adapter ...        # live survey vs baseline

verify  signature.driftglass.json --adapter ...
        [--tolerance 0.09] [--peak-tolerance 0.30]    # exit 0 pass / 1 fail
```

`verify` inherits `--seeds`, `--from`, `--size`, and temporal settings from the signature unless overridden — compare like with like.

## Scores and verdicts

Per-feature drift is a normalized 1-D Wasserstein distance over 21 stored quantiles (scale-free: normalized by the baseline's p5–p95 span). The headline **drift** is the weighted mean (ten interpretable features and four temporal at weight 1; the twelve hue-histogram bins at ⅓ each, so the palette counts as one voice, not twelve). **peak** is the worst single interpretable/temporal feature — it catches shifts concentrated in a subpopulation that the mean would dilute. Verdict bands (held < 0.035 ≤ cosmetic < 0.09 ≤ shift < 0.2 ≤ different species) and verify tolerances are *policy defaults*, not truth — tune them to how much your work is allowed to breathe.

## CI

```yaml
- name: Aesthetic regression test
  run: node driftglass.mjs verify signatures/atlas-001.driftglass.json \
         --adapter exec --cmd "node render.mjs {seed} {size} {out}" --json
```

## Signature format

`*.driftglass.json` — `{ tool, version, generator, n, seedBase, size, featNames, quantiles[22][21], means, stds, occupancy, spectrum, perSeed, temporal? }`. `perSeed` enables matched-seed forensics; strip it if you want a smaller public artifact (drift still works from quantiles alone). Small enough to embed inside a distributable format so the work's identity travels with the work.

## Honest limitations

Features are perceptual statistics, not semantics: a survey knows the field got busier and warmer, not that the birds now fly backwards. Signatures compare best like-with-like (same seeds, size, frames). Indexed-palette and interlaced PNGs aren't decoded — export truecolor. And drift thresholds encode taste; the instrument's job is to measure and name, yours is to judge.
