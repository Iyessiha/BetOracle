export type OutcomeProbabilities = { home: number; draw: number; away: number };

type Calibration = {
  sample_size?: number;
  home_bias?: number;
  draw_bias?: number;
  away_bias?: number;
  mean_brier?: number;
  updated_at?: string;
} | null | undefined;

function normalize(p: OutcomeProbabilities): OutcomeProbabilities {
  const safe = {
    home: Math.max(0.001, Number.isFinite(p.home) ? p.home : 0),
    draw: Math.max(0.001, Number.isFinite(p.draw) ? p.draw : 0),
    away: Math.max(0.001, Number.isFinite(p.away) ? p.away : 0),
  };
  const total = safe.home + safe.draw + safe.away;
  return { home: safe.home / total, draw: safe.draw / total, away: safe.away / total };
}

function factorial(n: number): number {
  let value = 1;
  for (let i = 2; i <= n; i++) value *= i;
  return value;
}

function poisson(lambda: number, goals: number): number {
  return Math.exp(-lambda) * Math.pow(lambda, goals) / factorial(goals);
}

/** Derive 1X2 probabilities from expected goals and a scoreline Poisson matrix. */
export function poissonOutcomes(xgHome: number, xgAway: number): OutcomeProbabilities {
  const homeRate = Math.max(0.15, Math.min(4.5, xgHome));
  const awayRate = Math.max(0.15, Math.min(4.5, xgAway));
  let home = 0, draw = 0, away = 0;
  for (let h = 0; h <= 10; h++) {
    for (let a = 0; a <= 10; a++) {
      const probability = poisson(homeRate, h) * poisson(awayRate, a);
      if (h > a) home += probability;
      else if (h === a) draw += probability;
      else away += probability;
    }
  }
  return normalize({ home, draw, away });
}

export function poissonGoalMarkets(xgHome: number, xgAway: number) {
  const homeRate = Math.max(0.15, Math.min(4.5, xgHome));
  const awayRate = Math.max(0.15, Math.min(4.5, xgAway));
  let btts = 0, over15 = 0, over25 = 0, over35 = 0;
  for (let h = 0; h <= 10; h++) {
    for (let a = 0; a <= 10; a++) {
      const probability = poisson(homeRate, h) * poisson(awayRate, a);
      if (h > 0 && a > 0) btts += probability;
      if (h + a > 1) over15 += probability;
      if (h + a > 2) over25 += probability;
      if (h + a > 3) over35 += probability;
    }
  }
  return { btts: Math.round(btts * 100), over15: Math.round(over15 * 100), over25: Math.round(over25 * 100), over35: Math.round(over35 * 100) };
}

/**
 * Apply conservative residual-bias calibration learned from settled forecasts.
 * The shrinkage and 5pp cap deliberately prevent a small sample from swinging picks.
 */
export function calibrateOutcomes(probabilities: OutcomeProbabilities, calibration: Calibration) {
  const sampleSize = Math.max(0, Number(calibration?.sample_size) || 0);
  const applied = sampleSize >= 20;
  if (!applied) {
    return {
      probabilities: normalize(probabilities),
      info: { applied: false, sample_size: sampleSize, mean_brier: calibration?.mean_brier ?? null, updated_at: calibration?.updated_at ?? null, max_adjustment_pp: 0 },
    };
  }

  const shrink = sampleSize / (sampleSize + 40);
  const adjustment = (bias: unknown) => Math.max(-0.05, Math.min(0.05, (Number(bias) || 0) * shrink));
  const adjusted = normalize({
    home: probabilities.home + adjustment(calibration?.home_bias),
    draw: probabilities.draw + adjustment(calibration?.draw_bias),
    away: probabilities.away + adjustment(calibration?.away_bias),
  });
  const maxAdjustment = Math.max(
    Math.abs(adjusted.home - probabilities.home),
    Math.abs(adjusted.draw - probabilities.draw),
    Math.abs(adjusted.away - probabilities.away),
  );
  return {
    probabilities: adjusted,
    info: {
      applied: true,
      sample_size: sampleSize,
      mean_brier: calibration?.mean_brier ?? null,
      updated_at: calibration?.updated_at ?? null,
      max_adjustment_pp: Math.round(maxAdjustment * 1000) / 10,
    },
  };
}
