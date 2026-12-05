// Undervisited Radar: rank the Roblox games under 25k visits most likely to
// pass 100k visits within 30 days. Offline, deterministic, Node 22.
// Usage: node main.ts                 (reads /input/<id>.in, writes /output/<id>.out)
//        node main.ts <in> <out>      (local testing)
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";

const args = process.argv.slice(2);
let inPath: string, outPath: string;
if (args.length >= 2) { inPath = args[0]; outPath = args[1]; }
else {
  // The sandbox mounts the case at /input and takes the answer from /output;
  // outside a container those mounts arrive as env vars instead.
  const inDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  const f = readdirSync(inDir).filter((x) => x.endsWith(".in"))[0];
  inPath = inDir + "/" + f;
  mkdirSync(outDir, { recursive: true });
  outPath = outDir + "/" + f.slice(0, -3) + ".out";
}
const snap = JSON.parse(readFileSync(inPath, "utf8"));
const games: any[] = snap.games || [];

// Platform drift: log-slope of the whole platform's daily visits. Breakout
// weeks drift up (+0.017..+0.069/day in practice); dead weeks sit near zero.
let drift = 0;
{
  const n = games.length ? games[0].daily_visits.length : 0;
  if (n > 1) {
    const tot: number[] = new Array(n).fill(0);
    for (const g of games) for (let t = 0; t < n; t++) tot[t] += g.daily_visits[t] || 0;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let t = 0; t < n; t++) {
      const y = Math.log(Math.max(tot[t], 1));
      sx += t; sy += y; sxx += t * t; sxy += t * y;
    }
    drift = (n * sxy - sx * sy) / (n * sxx - sx * sx);
  }
}

// Robust level: the smallest of the last 3 non-zero daily counts. A single
// spike day cannot inflate it; a sustained high level can.
function level(d: number[]): number {
  const nz = d.slice(-7).filter((x) => x > 0);
  if (!nz.length) return 0;
  return Math.min(...nz.slice(-3));
}

// Log-linear slope of log(x+1) over the non-zero entries of the last 7 days.
function slope7(d: number[]): number {
  const seg = d.slice(-7);
  const pts: [number, number][] = [];
  for (let i = 0; i < seg.length; i++) if (seg[i] > 0) pts.push([i, Math.log(seg[i] + 1)]);
  if (pts.length < 3) return 0;
  let mx = 0, my = 0;
  for (const [x, y] of pts) { mx += x; my += y; }
  mx /= pts.length; my /= pts.length;
  let num = 0, den = 0;
  for (const [x, y] of pts) { num += (x - mx) * (y - my); den += (x - mx) * (x - mx); }
  return den ? num / den : 0;
}

// Long-run growth: from the mean of the first 3 non-zero days to the level.
function growthLong(d: number[], L: number): number {
  const nz: [number, number][] = [];
  for (let i = 0; i < d.length; i++) if (d[i] > 0) nz.push([i, d[i]]);
  if (nz.length < 2) return 0;
  const f0 = nz.slice(0, 3).reduce((s, [, x]) => s + x, 0) / Math.min(3, nz.length);
  const span = (d.length - 1) - nz[0][0];
  if (span <= 0 || f0 <= 0) return 0;
  return Math.max(0, Math.min(0.2, Math.log(L / f0) / span));
}

// Predicted visits at snapshot + 30 days. 0 means "do not pick".
function predict(g: any): number {
  const d: number[] = g.daily_visits || [];
  if (g.visits >= 25000) return 0;
  const L = level(d);
  if (L <= 0) return 0;
  // Spike-decay guard: the last day must still hold >= 60% of the last-4 max.
  // A one-day spike that is already fading (6099 -> 2489 -> 1455) fails here.
  if (d[d.length - 1] < 0.6 * Math.max(...d.slice(-4))) return 0;
  const nzCount = d.filter((x) => x > 0).length;
  const fav = g.favorites / Math.max(g.visits, 1);
  const sess = g.avg_session_min || 0;
  // Staying-power tilt: favourites share and session length, noisily visible.
  const q = (1 + 5 * fav) * (1 + 0.5 * Math.max(0, sess - 10) / 20);
  if (nzCount < 5) {
    // New launch: almost no history. Launches are bimodal (explode or fizzle,
    // ~1 in 3 hit in a live week), so discount them: level x 30 days x 4 / 3.
    return (g.visits + L * 30 * 4 * q) / 3;
  }
  // Fading-launch guard: the last week must not be clearly shrinking.
  const s7 = slope7(d);
  if (s7 < -0.02) return 0;
  // Growth is the slower of the long-run and the recent-week slope: a game
  // whose early surge has stalled must not be extrapolated on its early rate.
  const gr = Math.min(Math.max(growthLong(d, L), 0), Math.max(s7, 0), 0.15);
  const p30 = gr > 0.005
    ? L * ((Math.pow(1 + gr, 30) - 1) / gr)
    : L * 30;
  return g.visits + p30 * q;
}

let ranked: string[] = [];
if (drift >= 0.01) {
  const cand: [number, string][] = [];
  for (const g of games) {
    if (g.visits >= 25000) continue;
    const tot = predict(g);
    if (tot >= 100000 - g.visits) cand.push([tot, String(g.id)]);
  }
  cand.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : 1));
  // Short lists in quiet weeks (a wrong pick dilutes a 2-breakout week hard);
  // up to 10 in viral weeks, where the denominator is already maxed out.
  ranked = cand.slice(0, drift >= 0.03 ? 10 : 6).map((c) => c[1]);
}
writeFileSync(outPath, JSON.stringify({ ranked }) + "\n");
