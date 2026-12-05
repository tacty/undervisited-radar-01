// Undervisited Radar — offline forecaster for Roblox breakouts.
//
// Reads one snapshot of game records and writes the ids most likely to pass
// 100,000 visits within 30 days, ranked surest first. Only games under
// 25,000 visits are eligible. Deterministic, no network, no dependencies.
// Node 22: `node main.ts <in> <out>`, or with no arguments it reads the
// single .in file in $MAKEFUN_INPUT_DIR (/input) and writes the matching
// .out to $MAKEFUN_OUTPUT_DIR (/output).
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Game = {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  daily_visits: number[];
};

const BREAKOUT = 100_000;
const ELIGIBLE_UNDER = 25_000;
const MAX_GROWTH = 0.15; // per day, cap on the forecast growth rate
const MIN_GROWTH = 0.05; // per day, floor: slower growers do not break out
const DEAD_DRIFT = 0.01; // platform drift below this: nothing breaks out
const VIRAL_DRIFT = 0.03; // drift at/above this: full 10-pick list

// Least-squares slope of log(x + 1) against the day index.
function logSlope(days: readonly number[]): number {
  const n = days.length;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    const y = Math.log(days[i] + 1);
    sx += i; sy += y; sxx += i * i; sxy += i * y;
  }
  const den = n * sxx - sx * sx;
  return den === 0 ? 0 : (n * sxy - sx * sy) / den;
}

// Visits over the next 30 days if `level` daily visits compound at rate r.
// A flat or falling rate just holds the level for 30 days.
function monthVisits(level: number, r: number): number {
  return r <= 1e-9 ? level * 30 : (level * ((1 + r) ** 30 - 1)) / r;
}

// Rank key for one eligible game, or null when it cannot break out:
// a guard trips, or the conservative forecast falls short of the visits
// still needed. The key is the forecast clearing the bar, so the surest
// picks sort first; the gate itself uses the capped growth rate.
function rankKey(g: Game): number | null {
  const d = g.daily_visits;
  const nz: number[] = [];
  const nzAt: number[] = [];
  for (let i = 0; i < d.length; i++) {
    if (d[i] > 0) { nz.push(d[i]); nzAt.push(i); }
  }
  if (nz.length === 0) return null;
  // Spike-proof level: the smallest of the last three days with visits.
  const level = Math.min(...nz.slice(-3));
  // One-day spike already fading: today must hold 60% of the last-4 peak.
  let peak = 0;
  for (let i = Math.max(0, d.length - 4); i < d.length; i++) peak = Math.max(peak, d[i]);
  if (d[d.length - 1] < 0.6 * peak) return null;
  // Fading launch: the last week must not be sliding down.
  const recent = logSlope(d.slice(-7));
  if (recent < -0.02) return null;
  // Staying power tilts the forecast, never gates it.
  const quality =
    (1 + (5 * g.favorites) / Math.max(1, g.visits)) *
    (1 + (0.5 * Math.max(0, g.avg_session_min - 10)) / 20);
  const need = BREAKOUT - g.visits;
  if (nz.length < 5) {
    // Barely any history: a lottery ticket, discounted 4-for-3. Growth
    // extrapolation was tried here and rejected: it floods the list with
    // young launches and drops the practice total from 8.79 to 5.58.
    const forecast = level * 30 * (4 / 3) * quality;
    return forecast >= need ? forecast / need : null;
  }
  // Long-run daily growth: from the mean of the first three days with
  // visits to the level, over the days between the middle of that window
  // and the last day with visits. Take the slower of it and the recent
  // week, so an early surge that has stalled is never extrapolated.
  const early = (nz[0] + nz[1] + nz[2]) / 3;
  const span = nzAt[nzAt.length - 1] - (nzAt[0] + nzAt[2]) / 2;
  const raw = Math.min((Math.log(level) - Math.log(early)) / span, recent);
  // Flat-high games do not break out: a forecast that only holds a high
  // level for 30 days falls short in practice, while every true breakout
  // in the practice weeks grew at 0.066/day or faster and every
  // sub-0.05 gate-passer was a miss. Drop slow growers outright.
  if (raw < MIN_GROWTH) return null;
  const gate = monthVisits(level, Math.min(raw, MAX_GROWTH)) * quality;
  if (gate < need) return null;
  return (monthVisits(level, raw) * quality) / need;
}

function rankSnapshot(snap: { games: Game[] }): string[] {
  const games = snap.games ?? [];
  if (games.length === 0) return [];
  const days = games[0].daily_visits.length;
  const totals = new Array<number>(days).fill(0);
  for (const g of games) {
    for (let t = 0; t < days; t++) totals[t] += g.daily_visits[t] ?? 0;
  }
  // Platform drift: when the whole platform is flat, nobody breaks out.
  const drift = logSlope(totals);
  if (drift < DEAD_DRIFT) return [];
  const cap = drift < VIRAL_DRIFT ? 6 : 10;
  const scored: { id: string; key: number }[] = [];
  for (const g of games) {
    if (g.visits >= ELIGIBLE_UNDER) continue;
    const key = rankKey(g);
    if (key !== null) scored.push({ id: g.id, key });
  }
  scored.sort((a, b) => b.key - a.key);
  return scored.slice(0, cap).map((s) => s.id);
}

function run(inPath: string, outPath: string): void {
  const snap = JSON.parse(readFileSync(inPath, "utf8")) as { games: Game[] };
  writeFileSync(outPath, JSON.stringify({ ranked: rankSnapshot(snap) }) + "\n");
}

const args = process.argv.slice(2);
if (args.length >= 2) {
  run(args[0], args[1]);
} else {
  const inDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  const ins = readdirSync(inDir).filter((f) => f.endsWith(".in")).sort();
  if (ins.length !== 1) {
    throw new Error(`expected exactly one .in file in ${inDir}, found ${ins.length}`);
  }
  run(join(inDir, ins[0]), join(outDir, ins[0].replace(/\.in$/, ".out")));
}
