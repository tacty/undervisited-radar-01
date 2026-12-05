// Undervisited Radar — rank under-25k-visit Roblox games by their odds of
// passing 100k visits within 30 days.
//
// Idea: a breakout is a game whose daily visits are already at a solid,
// spike-proof level AND still growing. The forecaster estimates each game's
// 30-day visits from its last 14 daily counts, applies a few guards against
// the three classic fakes (one-day spikes, flat-high games, fading launches),
// and picks the games whose predicted total clears 100k. A quiet platform
// week (the whole catalogue drifting down) means no pick at all.
//
// No network, no randomness, deterministic: the same snapshot always yields
// the same bytes.

import * as fs from "node:fs";
import * as path from "node:path";

const TARGET = 100_000;
const ELIGIBLE_BELOW = 25_000;
const MAX_PICKS = 10;

// --- tunables, fitted on the 12 public practice weeks -----------------------
// Growth cap for the 30-day forecast: never extrapolate faster than this.
const GROWTH_CAP = 0.15;
// A game growing slower than this is not a breakout, however high it sits:
// in the practice weeks every true breakout grew at >= 0.066/day, while
// every sub-0.05 passer was a flat-high miss (clean gap 0.0487 -> 0.0661).
const GROWTH_FLOOR = 0.05;
// Last day must still hold this share of the last-4-days max, else the
// game is a spike already fading.
const DECAY_GUARD = 0.6;
// Last-7-days log-slope must stay above this, else the launch is fading.
const FADE_FLOOR = -0.02;
// New launches (< 5 non-zero days) have no usable growth history: treat
// them as a lottery with level x 30 x 4/3, then divide by 3 — never
// extrapolate a launch's growth (tested: it floods the list and collapses
// the score).
const LAUNCH_MULT = 4.0;
const LAUNCH_DIV = 3.0;
// Staying-power tilt: favourites share and long sessions nudge the
// forecast up, never gate it.
const FAV_WEIGHT = 5.0;
const SESSION_WEIGHT = 0.5;
// Week gate: platform drift (log-slope of all games' daily visits) below
// this means a dead week -> empty list. List cap 6 on quiet weeks
// (drift < 0.03), 10 on viral weeks.
const DRIFT_GATE = 0.01;
const DRIFT_BAND = 0.03;
const CAP_QUIET = 6;
const CAP_VIRAL = 10;
// Pick gate: a game is picked when its predicted total reaches this share
// of the visits it still needs (100k - visits). 1.0 kept after testing
// 1.15, which dropped a true breakout without removing any fake.
const PICK_MARGIN = 1.0;

type Game = {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  daily_visits: number[];
};

/** Least-squares slope of ys against xs. */
function slope(xs: number[], ys: number[]): number {
  const n = xs.length;
  if (n === 0) return 0;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let den = 0;
  let num = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) * (xs[i] - mx);
  }
  return den === 0 ? 0 : num / den;
}

/**
 * Spike-proof level: the smallest of the last three non-zero daily counts
 * in the last week. One huge day cannot inflate it.
 */
function steadyLevel(daily: number[]): number {
  const tail = daily.slice(-7).filter((v) => v > 0);
  if (tail.length === 0) return 0;
  return Math.min(...tail.slice(-3));
}

/**
 * Long-run daily log-growth: from the mean of the first three non-zero
 * days up to the steady level, spread over the days between them.
 */
function earlyGrowth(daily: number[]): number {
  const nz: Array<[number, number]> = [];
  daily.forEach((v, i) => {
    if (v > 0) nz.push([i, v]);
  });
  if (nz.length < 2) return 0;
  const first = nz.slice(0, 3);
  const f0 = first.reduce((a, [, v]) => a + v, 0) / first.length;
  const level = steadyLevel(daily);
  const span = daily.length - 1 - nz[0][0];
  if (span <= 0 || level <= 0) return 0;
  return Math.max(0, Math.min(Math.log(level / Math.max(f0, 1)) / span, 0.2));
}

/** Log-slope of the last 7 days, over non-zero days only. */
function recentSlope(daily: number[]): number {
  const seg = daily.slice(-7);
  const pts: Array<[number, number]> = [];
  seg.forEach((v, i) => {
    if (v > 0) pts.push([i, v]);
  });
  if (pts.length < 3) return 0;
  return slope(
    pts.map(([i]) => i),
    pts.map(([, v]) => Math.log(v + 1)),
  );
}

/** Platform drift: log-slope of every game's summed daily visits. */
function weekDrift(games: Game[]): number {
  const ndays = games[0].daily_visits.length;
  const totals: number[] = [];
  for (let t = 0; t < ndays; t++) {
    totals.push(games.reduce((a, g) => a + (g.daily_visits[t] ?? 0), 0));
  }
  return slope(
    totals.map((_, i) => i),
    totals.map((t) => Math.log(Math.max(t, 1))),
  );
}

/**
 * Predicted visits at snapshot + 30 days, or null when the game fails a
 * guard. The forecast itself is visits + level x geometric growth x tilt.
 */
function forecastTotal(g: Game): number | null {
  const d = g.daily_visits;
  const level = steadyLevel(d);
  if (level <= 0) return null;
  if (d[d.length - 1] < DECAY_GUARD * Math.max(...d.slice(-4))) return null;

  const favShare = g.favorites / Math.max(g.visits, 1);
  const tilt =
    (1 + FAV_WEIGHT * favShare) *
    (1 + (SESSION_WEIGHT * Math.max(0, g.avg_session_min - 10)) / 20);

  const nzDays = d.filter((v) => v > 0).length;
  if (nzDays < 5) {
    // Fresh launch: no growth history to trust.
    return (g.visits + level * 30 * LAUNCH_MULT * tilt) / LAUNCH_DIV;
  }

  if (recentSlope(d) < FADE_FLOOR) return null;
  // Take the slower of the long-run and recent growth: a game whose early
  // surge has stalled is not extrapolated on its early rate.
  const raw = Math.min(earlyGrowth(d), recentSlope(d));
  if (raw < GROWTH_FLOOR) return null;
  const gr = Math.min(raw, GROWTH_CAP);
  const next30 = gr > 0.005 ? level * (((1 + gr) ** 30 - 1) / gr) : level * 30;
  return g.visits + next30 * tilt;
}

/** Ranked pick list for one snapshot (empty when the week looks dead). */
function rankGames(games: Game[]): string[] {
  const drift = weekDrift(games);
  if (drift < DRIFT_GATE) return [];
  const scored: Array<{ total: number; id: string }> = [];
  for (const g of games) {
    if (g.visits >= ELIGIBLE_BELOW) continue;
    const total = forecastTotal(g);
    if (total === null) continue;
    if (total >= (TARGET - g.visits) * PICK_MARGIN) scored.push({ total, id: g.id });
  }
  scored.sort((a, b) => b.total - a.total);
  const cap = drift >= DRIFT_BAND ? CAP_VIRAL : CAP_QUIET;
  return scored.slice(0, Math.min(cap, MAX_PICKS)).map((s) => s.id);
}

function main(): void {
  const inDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  fs.mkdirSync(outDir, { recursive: true });
  const files = fs
    .readdirSync(inDir)
    .filter((f) => f.endsWith(".in"))
    .sort();
  for (const file of files) {
    const snap = JSON.parse(
      fs.readFileSync(path.join(inDir, file), "utf8"),
    ) as { games: Game[] };
    const ranked = rankGames(snap.games);
    const outName = file.replace(/\.in$/, ".out");
    fs.writeFileSync(
      path.join(outDir, outName),
      JSON.stringify({ ranked }) + "\n",
      "utf8",
    );
  }
}

main();
