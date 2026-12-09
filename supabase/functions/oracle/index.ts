// supabase/functions/oracle/index.ts
// Oracle football : forme récente, probabilités de Poisson et calibration sur résultats vérifiés
//
// Sources intégrées :
//   [1] api-sports.io            → stats officielles (forme, H2H, standings)
//   [2] Modèle de Poisson alimenté par les buts et résultats récents
//   [3] API-Sports fixtures       → résultats récents sur les IDs d’équipes officiels
//   [4] football-news-api        → actualités via NewsAPI
//                                  github.com/arkasarkar2000/football-news-api
//   [5] LiveOddsApiAndGoalAlerts → cotes marché + value bets
//                                  github.com/jliakosgr/LiveOddsApiAndGoalAlerts
//   [6] football-database        → classement de la saison courante (fallback)
//                                  github.com/oritzio/football-database
//   [7] Claude AI (Anthropic)    → analyse narrative intelligente
//                                  claude-haiku-4-5-20251001

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { calibrateOutcomes, poissonGoalMarkets, poissonOutcomes } from "../_shared/football-model.ts";
import { refreshYesterdayFeedback } from "../_shared/model-feedback.ts";

const SUPABASE_URL    = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_KEY    = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const API_SPORTS_KEY  = Deno.env.get("API_SPORTS_KEY") ?? "";
const NEWS_API_KEY    = Deno.env.get("NEWS_API_KEY") ?? "";
const ANTHROPIC_KEY   = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const FBDB_BASE       = "https://raw.githubusercontent.com/oritzio/football-database/main";
const ANTHROPIC_BASE  = "https://api.anthropic.com/v1/messages";
// Modèle : claude-haiku-4-5-20251001 — rapide + économique pour analyses temps réel
const CLAUDE_MODEL    = "claude-haiku-4-5-20251001";

const cors = {
  "Access-Control-Allow-Origin":  "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
function json(d: unknown, s = 200) {
  return new Response(JSON.stringify(d), {
    status: s, headers: { ...cors, "Content-Type": "application/json" },
  });
}

// ══════════════════════════════════════════════════════════════════════
// [2] PROBABILITÉS POISSON — forme récente + correction statistique prudente
// ══════════════════════════════════════════════════════════════════════
function predictMatch(p: {
  homeWins: number; homeDraws: number; homeLosses: number;
  homeGoalsF: number; homeGoalsA: number;
  awayWins: number; awayDraws: number; awayLosses: number;
  awayGoalsF: number; awayGoalsA: number;
  recentHome?: any; recentAway?: any; calibration?: any;
}) {
  const hN = p.homeWins + p.homeDraws + p.homeLosses;
  const aN = p.awayWins + p.awayDraws + p.awayLosses;
  const hGF = p.homeGoalsF / hN, hGA = p.homeGoalsA / hN;
  const aGF = p.awayGoalsF / aN, aGA = p.awayGoalsA / aN;
  const blend = (seasonValue: number, recent: number, count: number) => {
    const weight = count >= 3 ? Math.min(0.35, count / 15) : 0;
    return seasonValue * (1 - weight) + recent * weight;
  };
  const homeFor = blend(hGF, p.recentHome?.avg_goals_for ?? hGF, p.recentHome?.matches ?? 0);
  const homeAgainst = blend(hGA, p.recentHome?.avg_goals_against ?? hGA, p.recentHome?.matches ?? 0);
  const awayFor = blend(aGF, p.recentAway?.avg_goals_for ?? aGF, p.recentAway?.matches ?? 0);
  const awayAgainst = blend(aGA, p.recentAway?.avg_goals_against ?? aGA, p.recentAway?.matches ?? 0);
  const xgH = Math.max(0.15, Math.min(4.5, (homeFor + awayAgainst) / 2 * 1.08));
  const xgA = Math.max(0.15, Math.min(4.5, (awayFor + homeAgainst) / 2 * 0.92));
  const base = poissonOutcomes(xgH, xgA);
  const calibrated = calibrateOutcomes(base, p.calibration);
  const p1 = Math.round(calibrated.probabilities.home * 100);
  const p2 = Math.round(calibrated.probabilities.away * 100);
  const px = 100 - p1 - p2;
  const goals = poissonGoalMarkets(xgH, xgA);
  const scores: Record<string, number> = { "1": p1, "x": px, "2": p2, "1x": p1 + px, "2x": p2 + px };
  const picks: Record<string, number> = { ...scores, gg: goals.btts, ov15: goals.over15, ov25: goals.over25, ov35: goals.over35 };
  const result = Object.entries(scores).reduce((a, b) => a[1] > b[1] ? a : b)[0];
  const pick = Object.entries(picks).reduce((a, b) => a[1] > b[1] ? a : b)[0];
  return {
    g: Math.round((xgH + xgA) * 10) / 10,
    gg: goals.btts, ov15: goals.over15, ov25: goals.over25, ov35: goals.over35,
    choice: scores[result], result, pick, p1, px, p2, xgH, xgA,
    calibration: calibrated.info,
    base_probabilities: base,
  };
}

// ══════════════════════════════════════════════════════════════════════
// [1] API-SPORTS.IO
// ══════════════════════════════════════════════════════════════════════
async function apiSports(endpoint: string) {
  if (!API_SPORTS_KEY) return null;
  try {
    const r = await fetch(`https://v3.football.api-sports.io/${endpoint}`, {
      headers: { "x-apisports-key": API_SPORTS_KEY },
    });
    const d = await r.json();
    return d.response ?? null;
  } catch { return null; }
}
function footballSeason(date = new Date()): number {
  return date.getUTCMonth() >= 6 ? date.getUTCFullYear() : date.getUTCFullYear() - 1;
}

function normalizeName(value: string) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

const TEAM_SEARCH_ALIASES: Record<string, string[]> = {
  psg: ["Paris Saint Germain"],
  lyon: ["Olympique Lyonnais"],
  marseille: ["Olympique Marseille"],
  monaco: ["AS Monaco"],
  dortmund: ["Borussia Dortmund"],
  bresil: ["Brazil"],
  "etats unis": ["USA"],
  "manchester city": ["Manchester City FC"],
  "manchester united": ["Manchester United FC"],
};

async function resolveTeam(name: string) {
  const query = normalizeName(name);
  const alternatives = TEAM_SEARCH_ALIASES[query] || [];
  for (const searchName of [name, ...alternatives]) {
    const rows = await apiSports(`teams?search=${encodeURIComponent(searchName)}`);
    if (!Array.isArray(rows)) continue;
    const exact = rows.filter((row: any) => normalizeName(row.team?.name || "") === normalizeName(searchName));
    if (exact.length === 1) return exact[0].team;
    const partial = rows.filter((row: any) => {
      const candidate = normalizeName(row.team?.name || "");
      const needle = normalizeName(searchName);
      return candidate && needle && (candidate.includes(needle) || needle.includes(candidate));
    });
    if (partial.length === 1) return partial[0].team;
    if (rows.length === 1) return rows[0].team;
  }
  return null;
}

const LEAGUE_ALIASES: Array<{ id: number; names: string[] }> = [
  { id: 2, names: ["champions league", "ligue des champions", "ucl"] },
  { id: 39, names: ["premier league", "premier league anglaise"] },
  { id: 61, names: ["ligue 1", "ligue 1 france"] },
  { id: 140, names: ["la liga", "liga"] },
  { id: 78, names: ["bundesliga"] },
  { id: 135, names: ["serie a"] },
  { id: 1, names: ["coupe du monde", "world cup", "fifa world cup"] },
  { id: 3, names: ["europa league", "ligue europa"] },
];

async function resolveLeague(teamAId: number, teamBId: number, requestedName = "") {
  const season = footballSeason();
  const [leaguesA, leaguesB] = await Promise.all([
    apiSports(`leagues?team=${teamAId}&season=${season}`),
    apiSports(`leagues?team=${teamBId}&season=${season}`),
  ]);
  if (!Array.isArray(leaguesA) || !Array.isArray(leaguesB)) return null;
  const otherIds = new Set(leaguesB.map((row: any) => Number(row.league?.id)).filter(Number.isFinite));
  const common = leaguesA.filter((row: any) => otherIds.has(Number(row.league?.id)));
  const query = normalizeName(requestedName);
  if (query) {
    const alias = LEAGUE_ALIASES.find(entry => entry.names.some(name => normalizeName(name) === query || query.includes(normalizeName(name))));
    const named = common.find((row: any) => {
      const name = normalizeName(row.league?.name || "");
      return name === query || name.includes(query) || query.includes(name);
    });
    const mapped = alias && common.find((row: any) => Number(row.league?.id) === alias.id);
    if (named || mapped) return Number((named || mapped).league.id);
    return null;
  }
  const priority = [2, 39, 61, 140, 78, 135, 1, 3];
  const selected = common.find((row: any) => priority.includes(Number(row.league?.id))) || common[0];
  return selected ? Number(selected.league.id) : null;
}

function extractStats(s: any) {
  const f = s?.fixtures;
  return {
    wins: (f?.wins?.home ?? 0) + (f?.wins?.away ?? 0),
    draws: (f?.draws?.home ?? 0) + (f?.draws?.away ?? 0),
    losses: (f?.loses?.home ?? 0) + (f?.loses?.away ?? 0),
    goalsF: s?.goals?.for?.total?.total ?? 0,
    goalsA: s?.goals?.against?.total?.total ?? 0,
    teamName: s?.team?.name ?? "",
    teamLogo: s?.team?.logo ?? "",
  };
}
function getPos(standings: any, teamId: number): number | null {
  if (!standings?.[0]?.league?.standings) return null;
  for (const g of standings[0].league.standings) {
    const e = g.find((e: any) => e.team?.id === teamId);
    if (e) return e.rank;
  }
  return null;
}

// ══════════════════════════════════════════════════════════════════════
// [3] FORME RÉCENTE — résultats API-Sports avec IDs officiels cohérents
// ══════════════════════════════════════════════════════════════════════
async function fetchRecentForm(teamId: number, leagueId: number) {
  const fixtures = await apiSports(`fixtures?team=${teamId}&league=${leagueId}&last=8&season=${footballSeason()}`);
  if (!Array.isArray(fixtures)) return null;
  const completed = fixtures.filter((f: any) =>
    ["FT", "AET", "PEN"].includes(f.fixture?.status?.short) && f.goals?.home != null && f.goals?.away != null
  ).sort((a: any, b: any) => new Date(a.fixture?.date ?? 0).getTime() - new Date(b.fixture?.date ?? 0).getTime()).slice(-5);
  if (completed.length < 3) return null;
  const form = completed.map((f: any) => {
    const isHome = f.teams?.home?.id === teamId;
    const scored = Number(isHome ? f.goals.home : f.goals.away);
    const conceded = Number(isHome ? f.goals.away : f.goals.home);
    return scored > conceded ? "W" : scored === conceded ? "D" : "L";
  });
  const goals = completed.reduce((acc: any, f: any) => {
    const isHome = f.teams?.home?.id === teamId;
    acc.for += Number(isHome ? f.goals.home : f.goals.away);
    acc.against += Number(isHome ? f.goals.away : f.goals.home);
    return acc;
  }, { for: 0, against: 0 });
  const wins = form.filter((r: string) => r === "W").length;
  return {
    form, form_str: form.join(""), matches: completed.length,
    form_label: wins >= 4 ? "🔥 Grande forme" : wins >= 3 ? "✅ Bonne forme" : wins >= 2 ? "⚡ Instable" : "❌ Mauvaise forme",
    avg_goals_for: goals.for / completed.length,
    avg_goals_against: goals.against / completed.length,
    source: "api-sports.io",
  };
}

async function findUpcomingFixture(teamAId: number, teamBId: number, leagueId: number) {
  const fixtures = await apiSports(`fixtures?team=${teamAId}&league=${leagueId}&next=10&season=${footballSeason()}`);
  if (!Array.isArray(fixtures)) return null;
  return fixtures.find((fixture: any) =>
    fixture.teams?.home?.id === teamAId
    && fixture.teams?.away?.id === teamBId
    && ["NS", "TBD"].includes(fixture.fixture?.status?.short)
  ) ?? null;
}

// ══════════════════════════════════════════════════════════════════════
// [6] FOOTBALL-DATABASE fallback — github.com/oritzio/football-database
// ══════════════════════════════════════════════════════════════════════
const LEAGUE_SLUGS: Record<number, string> = {
  2: "champions-league", 39: "premier-league", 61: "ligue-1",
  140: "la-liga", 135: "serie-a", 78: "bundesliga",
};
async function fetchFBDB(leagueId: number, teamName: string) {
  const slug = LEAGUE_SLUGS[leagueId];
  const season = footballSeason();
  const path = slug ? `${slug}/${season}-${season + 1}` : null;
  if (!path) return null;
  try {
    const r = await fetch(`${FBDB_BASE}/${path}/standings.json`);
    if (!r.ok) return null;
    const data = await r.json();
    const entry = data?.standings?.find((t: any) =>
      t.team?.toLowerCase().includes(teamName.toLowerCase().slice(0, 6))
    );
    if (!entry) return null;
    return {
      position: entry.position, points: entry.points, played: entry.played,
      wins: entry.wins, draws: entry.draws, losses: entry.losses,
      gf: entry.goalsFor, ga: entry.goalsAgainst, source: "football-database",
    };
  } catch { return null; }
}

// ══════════════════════════════════════════════════════════════════════
// [4] FOOTBALL NEWS — github.com/arkasarkar2000/football-news-api
// ══════════════════════════════════════════════════════════════════════
async function fetchNews(teamA: string, teamB: string): Promise<any[]> {
  if (!NEWS_API_KEY || !teamA || !teamB) return [];
  try {
    const q = encodeURIComponent(`"${teamA}" OR "${teamB}"`);
    const r = await fetch(
      `https://newsapi.org/v2/everything?q=${q}&language=fr&pageSize=4&sortBy=publishedAt&apiKey=${NEWS_API_KEY}`
    );
    const d = await r.json();
    return (d.articles ?? []).slice(0, 4).map((a: any) => ({
      title: a.title, source: a.source?.name,
      published: a.publishedAt?.slice(0, 10), url: a.url,
    }));
  } catch { return []; }
}

// ══════════════════════════════════════════════════════════════════════
// [5] LIVE ODDS + VALUE BETS — github.com/jliakosgr/LiveOddsApiAndGoalAlerts
// ══════════════════════════════════════════════════════════════════════
async function fetchOdds(fixtureId: number) {
  if (!fixtureId || !API_SPORTS_KEY) return null;
  try {
    const data = await apiSports(`odds?fixture=${fixtureId}&bet=1`);
    const values = data?.[0]?.bookmakers?.[0]?.bets?.[0]?.values;
    if (!values) return null;
    return {
      odds_1: parseFloat(values.find((v: any) => v.value === "Home")?.odd ?? "0"),
      odds_x: parseFloat(values.find((v: any) => v.value === "Draw")?.odd ?? "0"),
      odds_2: parseFloat(values.find((v: any) => v.value === "Away")?.odd ?? "0"),
      bookmaker: data[0].bookmakers[0]?.name ?? "Bwin",
    };
  } catch { return null; }
}
function detectValueBets(p1: number, px: number, p2: number, odds: any) {
  if (!odds) return [];
  const res: any[] = [];
  const check = (pick: string, proba: number, odd: number) => {
    if (odd <= 1) return;
    const imp = (1 / odd) * 100, val = proba - imp;
    if (val > 3) {
      const kelly = Math.max(0, proba / 100 - (1 - proba / 100) / (odd - 1));
      res.push({
        pick, oracle_proba: proba, market_odds: odd,
        implied_proba: Math.round(imp), value_pct: Math.round(val * 10) / 10,
        kelly_pct: Math.round(kelly * 100 * 10) / 10,
        rating: val > 10 ? "⭐⭐⭐ Excellent" : val > 6 ? "⭐⭐ Bon" : "⭐ Acceptable",
      });
    }
  };
  check("1", p1, odds.odds_1); check("X", px, odds.odds_x); check("2", p2, odds.odds_2);
  return res.sort((a, b) => b.value_pct - a.value_pct);
}

// ══════════════════════════════════════════════════════════════════════
// [7] CLAUDE AI — Analyse narrative intelligente
//     Modèle : claude-haiku-4-5-20251001 (rapide, économique)
//     Endpoint : https://api.anthropic.com/v1/messages
// ══════════════════════════════════════════════════════════════════════
async function claudeAnalysis(data: {
  teamA: string; teamB: string; league: string;
  smart: any; h2h: any; sofaA: any; sofaB: any;
  posA: number | null; posB: number | null; valueBets: any[];
  news: any[];
}): Promise<{ narrative: string; recommendation: string; risk_warning: string } | null> {
  if (!ANTHROPIC_KEY) return null;

  const prompt = `Tu es l'Oracle de Betoracl Pro, expert en analyse de paris sportifs pour l'Afrique de l'Ouest.

MATCH : ${data.teamA} vs ${data.teamB} — ${data.league}

DONNÉES :
- Probabilités : 1=${data.smart.p1}%, X=${data.smart.px}%, 2=${data.smart.p2}%
- xG domicile: ${Math.round(data.smart.xgH * 10) / 10} | xG extérieur: ${Math.round(data.smart.xgA * 10) / 10}
- BTTS: ${data.smart.gg}% | Over 1.5: ${data.smart.ov15}% | Over 2.5: ${data.smart.ov25}%
- Pick algorithmique: ${data.smart.pick} (${data.smart.choice}% de probabilité du pick)
- Calibration: ${data.smart.calibration.applied ? `active sur ${data.smart.calibration.sample_size} fixtures réglées (score Brier moyen ${data.smart.calibration.mean_brier ?? "N/D"})` : `non appliquée, ${data.smart.calibration.sample_size}/20 fixtures réglées minimum`}
- Classement: ${data.teamA} #${data.posA ?? "N/D"} | ${data.teamB} #${data.posB ?? "N/D"}
- Forme ${data.teamA}: ${data.sofaA?.form_str ?? "N/D"} (${data.sofaA?.form_label ?? "N/D"})
- Forme ${data.teamB}: ${data.sofaB?.form_str ?? "N/D"} (${data.sofaB?.form_label ?? "N/D"})
- H2H (${data.h2h.total} matchs): ${data.teamA} ${data.h2h.wins_a}V — ${data.h2h.draws}N — ${data.h2h.wins_b}V ${data.teamB}
- Moyenne buts H2H: ${data.h2h.avg_goals}
${data.valueBets.length > 0 ? `- Value bets détectés: ${data.valueBets.map(v => `${v.pick} @ ${v.market_odds} (+${v.value_pct}%)`).join(", ")}` : ""}
${data.news.length > 0 ? `- Actualités récentes: ${data.news.map(n => n.title).slice(0, 2).join(" | ")}` : ""}

Réponds UNIQUEMENT en JSON valide (pas de markdown, pas d'explication) :
{
  "narrative": "Analyse narrative du match en 3-4 phrases, ton expert, cite les données clés, adapté aux parieurs d'Afrique de l'Ouest",
  "recommendation": "Recommandation concrète et directe en 1-2 phrases (quel pari, pourquoi, quelle mise suggérée en % bankroll)",
  "risk_warning": "Avertissement sur les risques spécifiques à ce match en 1 phrase"
}`;

  try {
    const r = await fetch(ANTHROPIC_BASE, {
      method: "POST",
      headers: {
        "Content-Type":      "application/json",
        "x-api-key":         ANTHROPIC_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model:      CLAUDE_MODEL,
        max_tokens: 600,
        messages:   [{ role: "user", content: prompt }],
      }),
    });

    const d = await r.json();
    const text = d.content?.[0]?.text ?? "";

    // Parser la réponse JSON de Claude
    const cleaned = text.replace(/```json\n?/g, "").replace(/```\n?/g, "").trim();
    return JSON.parse(cleaned);
  } catch (e) {
    console.error("[Claude] Erreur analyse:", e);
    return null;
  }
}

// ══════════════════════════════════════════════════════════════════════
// MAIN
// ══════════════════════════════════════════════════════════════════════
serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  try {
    const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
    const token = req.headers.get("Authorization")?.replace("Bearer ", "") ?? "";
    const { data: { user }, error: ae } = await supabase.auth.getUser(token);
    if (ae || !user) return json({ error: "Non authentifié" }, 401);

    const { data: profile } = await supabase
      .from("profiles").select("plan,plan_expires_at").eq("id", user.id).single();
    const hasPlan = (min: string) => {
      if (!profile?.plan_expires_at) return min === "free";
      if (new Date(profile.plan_expires_at) <= new Date()) return min === "free";
      return ["free","starter","pro","elite"].indexOf(profile.plan)
          >= ["free","starter","pro","elite"].indexOf(min);
    };

    const requestData = await req.json();
    let team_a_id = Number(requestData.team_a_id) || 0;
    let team_b_id = Number(requestData.team_b_id) || 0;
    let league_id = Number(requestData.league_id) || 0;
    const teamAQuery = String(requestData.team_a_name || "").trim();
    const teamBQuery = String(requestData.team_b_name || "").trim();
    const leagueName = String(requestData.league_name || "").trim();
    let requestedFixtureId = Number(requestData.fixture_id) || 0;
    if ((!team_a_id || !team_b_id) && (!teamAQuery || !teamBQuery)) {
      return json({ error: "Indique les identifiants ou les noms des deux équipes", code: "TEAMS_REQUIRED" }, 400);
    }
    if (!API_SPORTS_KEY) return json({ error: "Source de données indisponible", code: "DATA_SOURCE_UNAVAILABLE" }, 503);
    if (!team_a_id || !team_b_id) {
      const [resolvedA, resolvedB] = await Promise.all([resolveTeam(teamAQuery), resolveTeam(teamBQuery)]);
      if (!resolvedA || !resolvedB) {
        return json({ error: "Une équipe est introuvable ou son nom est ambigu. Choisis le nom officiel affiché par l’API.", code: "TEAM_NOT_RESOLVED" }, 422);
      }
      team_a_id = Number(resolvedA.id);
      team_b_id = Number(resolvedB.id);
    }
    if (!Number.isInteger(team_a_id) || !Number.isInteger(team_b_id) || team_a_id === team_b_id) {
      return json({ error: "Identifiants d’équipes invalides", code: "INVALID_TEAMS" }, 400);
    }
    if (!league_id) league_id = Number(await resolveLeague(team_a_id, team_b_id, leagueName)) || 0;
    if (!Number.isInteger(league_id) || league_id <= 0) {
      return json({ error: "Impossible de déterminer une compétition commune. Précise la ligue du match.", code: "LEAGUE_NOT_RESOLVED" }, 422);
    }

    // ── COLLECTE PARALLÈLE — toutes sources ──
    const [rawA, rawB, rawH2H, rawStand, rawOddsInitial, formA, formB, fixtureMeta] = await Promise.all([
      apiSports(`teams/statistics?team=${team_a_id}&league=${league_id}&season=${footballSeason()}`),
      apiSports(`teams/statistics?team=${team_b_id}&league=${league_id}&season=${footballSeason()}`),
      apiSports(`fixtures/headtohead?h2h=${team_a_id}-${team_b_id}&last=10`),
      apiSports(`standings?league=${league_id}&season=${footballSeason()}`),
      hasPlan("pro") && requestedFixtureId ? fetchOdds(requestedFixtureId) : Promise.resolve(null),
      fetchRecentForm(team_a_id, league_id), fetchRecentForm(team_b_id, league_id),
      requestedFixtureId
        ? apiSports(`fixtures?id=${requestedFixtureId}`).then((rows: any) => Array.isArray(rows) ? rows[0] : null)
        : findUpcomingFixture(team_a_id, team_b_id, league_id),
    ]);

    let rawOdds = rawOddsInitial;
    const stA = extractStats(rawA), stB = extractStats(rawB);
    const validFixture = fixtureMeta
      && fixtureMeta.teams?.home?.id === team_a_id
      && fixtureMeta.teams?.away?.id === team_b_id
      && ["NS", "TBD"].includes(fixtureMeta.fixture?.status?.short)
      && new Date(fixtureMeta.fixture?.date || 0).getTime() > Date.now()
      ? fixtureMeta : null;
    if (hasPlan("pro") && validFixture && !rawOdds) rawOdds = await fetchOdds(validFixture.fixture.id);
    const posA = getPos(rawStand, team_a_id), posB = getPos(rawStand, team_b_id);

    // Fallback football-database [6] si stats manquantes
    const [dbA, dbB] = await Promise.all([
      stA.wins + stA.draws + stA.losses < 3 ? fetchFBDB(league_id, stA.teamName) : Promise.resolve(null),
      stB.wins + stB.draws + stB.losses < 3 ? fetchFBDB(league_id, stB.teamName) : Promise.resolve(null),
    ]);
    if (dbA) { stA.wins = stA.wins || dbA.wins || 0; stA.draws = stA.draws || dbA.draws || 0; stA.losses = stA.losses || dbA.losses || 0; stA.goalsF = stA.goalsF || dbA.gf || 0; stA.goalsA = stA.goalsA || dbA.ga || 0; }
    if (dbB) { stB.wins = stB.wins || dbB.wins || 0; stB.draws = stB.draws || dbB.draws || 0; stB.losses = stB.losses || dbB.losses || 0; stB.goalsF = stB.goalsF || dbB.gf || 0; stB.goalsA = stB.goalsA || dbB.ga || 0; }

    const sampleA = stA.wins + stA.draws + stA.losses;
    const sampleB = stB.wins + stB.draws + stB.losses;
    if (sampleA < 3 || sampleB < 3 || stA.goalsF + stA.goalsA + stB.goalsF + stB.goalsA <= 0) {
      return json({ error: "Données statistiques insuffisantes pour produire une analyse fiable", code: "INSUFFICIENT_DATA", available: { equipe_a: sampleA, equipe_b: sampleB } }, 422);
    }

    // La première analyse du jour synchronise une seule fois les scores finaux de la veille.
    await refreshYesterdayFeedback(supabase, API_SPORTS_KEY);
    const { data: calibrationRow } = await supabase.from("model_calibration")
      .select("sample_size,home_bias,draw_bias,away_bias,mean_brier,updated_at").eq("id", true).maybeSingle();

    // Modèle Poisson pondéré par la forme récente vérifiée; biais réajusté avec les prévisions déjà réglées.
    const smart = predictMatch({
      homeWins: stA.wins, homeDraws: stA.draws, homeLosses: stA.losses,
      homeGoalsF: stA.goalsF, homeGoalsA: stA.goalsA,
      awayWins: stB.wins, awayDraws: stB.draws, awayLosses: stB.losses,
      awayGoalsF: stB.goalsF, awayGoalsA: stB.goalsA,
      recentHome: formA, recentAway: formB, calibration: calibrationRow,
    });

    // H2H
    const fx = rawH2H ?? [];
    const h2h = {
      total: fx.length,
      wins_a: fx.filter((f: any) => f.teams?.home?.id === team_a_id ? f.goals?.home > f.goals?.away : f.goals?.away > f.goals?.home).length,
      draws: fx.filter((f: any) => f.goals?.home === f.goals?.away).length,
      wins_b: 0,
      avg_goals: fx.length ? Math.round(fx.reduce((s: number, f: any) => s + (f.goals?.home || 0) + (f.goals?.away || 0), 0) / fx.length * 10) / 10 : null,
      last_5: fx.slice(-5).map((f: any) => ({
        date: f.fixture?.date?.slice(0, 10), score: `${f.goals?.home}-${f.goals?.away}`,
        win: f.teams?.home?.id === team_a_id
          ? (f.goals?.home > f.goals?.away ? "A" : f.goals?.home === f.goals?.away ? "X" : "B")
          : (f.goals?.away > f.goals?.home ? "A" : f.goals?.away === f.goals?.home ? "X" : "B"),
      })),
    };
    h2h.wins_b = h2h.total - h2h.wins_a - h2h.draws;

    // [5] Value bets
    const valueBets = detectValueBets(smart.p1, smart.px, smart.p2, rawOdds);

    // [4] News (plan pro)
    const news = hasPlan("pro") ? await fetchNews(stA.teamName, stB.teamName) : [];

    // Score confiance
    const srcCount = [
      stA.wins + stA.draws > 3, stB.wins + stB.draws > 3, h2h.total > 0,
      !!formA, !!formB, posA !== null && posA < 25, posB !== null && posB < 25, !!rawOdds, !!dbA || !!dbB,
    ].filter(Boolean).length;
    const sampleScore = Math.min(1, Math.min(sampleA, sampleB) / 8);
    const sourceScore = Math.min(1, srcCount / 7);
    const calibrationBonus = Math.min(6, Math.floor((Number(calibrationRow?.sample_size) || 0) / 10));
    const confidence = Math.min(92, Math.round(42 + sampleScore * 32 + sourceScore * 14 + calibrationBonus));

    // [7] CLAUDE AI — analyse narrative (plan starter+)
    const aiAnalysis = hasPlan("starter") ? await claudeAnalysis({
      teamA: stA.teamName || `Équipe ${team_a_id}`,
      teamB: stB.teamName || `Équipe ${team_b_id}`,
      league: `Ligue ${league_id}`,
      smart, h2h, sofaA: formA, sofaB: formB, posA, posB, valueBets, news,
    }) : null;

    // Scénarios (plan pro)
    const scenarios = hasPlan("pro") ? [
      { label: `Victoire ${stA.teamName || "Domicile"}`, pick: "1", proba: smart.p1, score_est: `${Math.max(1, Math.round(smart.xgH))}-${Math.max(0, Math.round(smart.xgA) - 1)}`, key_factor: posA !== null && posB !== null && posA < posB ? "Meilleur classement" : "Forme récente" },
      { label: "Match nul", pick: "X", proba: smart.px, score_est: "1-1", key_factor: "Équipes de valeur similaire" },
      { label: `Victoire ${stB.teamName || "Extérieur"}`, pick: "2", proba: smart.p2, score_est: `${Math.max(0, Math.round(smart.xgH) - 1)}-${Math.max(1, Math.round(smart.xgA))}`, key_factor: posA !== null && posB !== null && posB < posA ? "Mieux classé" : "Force offensive" },
    ] : null;

    const sources = [
      API_SPORTS_KEY ? "api-sports.io" : null,
      formA || formB ? "api-sports-forme-récente" : null,
      smart.calibration.applied ? "calibration-sur-résultats-réels" : null,
      dbA || dbB ? "football-database" : null,
      rawOdds ? "live-odds (LiveOddsAPI)" : null,
      news.length > 0 ? "football-news-api" : null,
      "poisson-forme-récente",
      aiAnalysis ? `claude-ai (${CLAUDE_MODEL})` : null,
    ].filter(Boolean);

    const oracle_result = {
      proba_1: smart.p1, proba_x: smart.px, proba_2: smart.p2,
      pick: smart.pick, result: smart.result,
      g: smart.g, gg: smart.gg, ov15: smart.ov15, ov25: smart.ov25, ov35: smart.ov35,
      xg_home: Math.round(smart.xgH * 10) / 10, xg_away: Math.round(smart.xgA * 10) / 10,
      positions: { a: posA, b: posB },
      standings_a: dbA, standings_b: dbB,
      form_a: formA, form_b: formB,
      h2h,
      market_odds: rawOdds,
      value_bets: hasPlan("pro") ? valueBets : null,
      scenarios,
      news: hasPlan("pro") ? news : null,
      // [7] Analyse Claude
      ai_analysis: aiAnalysis,
      confidence,
      calibration: smart.calibration,
      confidence_basis: { samples: { a: sampleA, b: sampleB }, calibration_samples: Number(calibrationRow?.sample_size) || 0 },
      risk_level: confidence > 78 ? "faible" : confidence > 65 ? "modéré" : "élevé",
      sources,
      generated_at: new Date().toISOString(),
    };

    const { data: analysis } = await supabase.from("analyses").insert({
      user_id: user.id,
      team_a_id, team_a_name: stA.teamName || `Équipe ${team_a_id}`,
      team_b_id, team_b_name: stB.teamName || `Équipe ${team_b_id}`,
      league_id, match_date: validFixture?.fixture?.date?.slice(0, 10) ?? null, oracle_result, confidence,
      plan_required: "starter", is_locked: !hasPlan("starter"),
    }).select().single();

    if (validFixture) {
      const { error: forecastError } = await supabase.from("model_forecasts").insert({
        fixture_id: validFixture.fixture.id,
        match_date: validFixture.fixture.date.slice(0, 10),
        league_id, team_a_id, team_b_id,
        probabilities: { home: smart.p1 / 100, draw: smart.px / 100, away: smart.p2 / 100 },
        predicted_pick: smart.result, source: "oracle",
      });
      if (forecastError) console.warn("[Oracle] Feedback forecast non enregistré:", forecastError.message);
    }

    if (hasPlan("starter")) {
      return json({ ...oracle_result, analysis_id: analysis?.id, locked: false });
    }

    // Plan Free — aperçu limité (sans analyse Claude)
    return json({
      proba_1: smart.p1, proba_x: smart.px, proba_2: smart.p2,
      gg: smart.gg, ov15: smart.ov15, confidence,
      locked: true,
      locked_fields: ["g","ov25","ov35","h2h","form_a","form_b","scenarios",
                      "value_bets","market_odds","ai_analysis","news","standings_a","standings_b"],
      analysis_id: analysis?.id,
    });

  } catch (err) {
    console.error("[Oracle v3]", err);
    return json({ error: "Erreur Oracle", detail: String(err) }, 500);
  }
});
