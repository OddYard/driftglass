/* Stand-in for ANY external renderer (TouchDesigner, Processing, a shader
   pipeline, a Python script...). Usage:
     node demo-exec-renderer.mjs <seed> <size> <outfile.png>
   DriftGlass drives it via:
     --adapter exec --cmd "node demo-exec-renderer.mjs {seed} {size} {out}" */
import { writeFileSync } from "node:fs";
import { encodePng, seedRng } from "./driftglass.mjs";
import { pixels } from "./demo-pixels.mjs";

const [seed, size, out] = process.argv.slice(2);
const S = parseInt(size);
const rgba = pixels(seedRng(parseInt(seed)), S);
writeFileSync(out, encodePng(rgba, S, S));
