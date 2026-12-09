// supabase/functions/coupons/index.ts
// Edge Function : Génération + publication du coupon du jour
// Déclenchement : pg_cron à 08h00 WAT (07h00 UTC) chaque matin
// OU appel manuel : POST /functions/v1/coupons { action: "generate"|"publish" }

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { calibrateOutcomes, poissonOutcomes } from "../_shared/football-model.ts";
import { refreshYesterdayFeedback } from "../_shared/model-feedback.ts";

const SUPABASE_URL    = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_KEY    = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const API_SPORTS_KEY  = Deno.env.get("API_SPORTS_KEY")!;
const TELEGRAM_TOKEN  = Deno.env.get("TELEGRAM_BOT_TOKEN")!;
const TELEGRAM_CHAN   = Deno.env.get("TELEGRAM_CHANNEL_ID")!; // ex: @betoracl_pro

const corsHeaders = {
  "Access-Control-Allow-Origin":  "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// Bookmakers avec liens d'affiliation
const BOOKMAKERS = [
  { name: "1XBET",     url: "https://affpa.top/L?tag=d_1666879m_97c_&site=1666879&ad=97" },
  { name: "BETWINNER", url: "https://bwredir.com/2gdj" },
  { name: "MEGAPARI",  url: "https://refpaiozdg.top/L?" },
  { name: "1Win",      url: "https://1wync.com/?p=3qq3" },
];

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
  const body = await req.json().catch(() => ({}));
  const action = body.action ?? "generate";

  if (action === "generate" || action === "auto") {
    return await generateDailyCoupon(supabase);
  }
  if (action === "publish") {
    const coupon_id = body.coupon_id;
    return await publishToTelegram(supabase, coupon_id);
  }

  return new Response(JSON.stringify({ error: "Action invalide" }), {
    status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" }
  });
});

// ─────────────────────────────────────────────────────────
// 1. GÉNÉRATION DU COUPON QUOTIDIEN
// ─────────────────────────────────────────────────────────
async function generateDailyCoupon(supabase: any) {
  const today = new Date().toISOString().split("T")[0];
  if (!API_SPORTS_KEY) return json({ error: "API Sports indisponible, impossible de calculer des cotes réelles", code: "DATA_SOURCE_UNAVAILABLE" }, 503);

  // Résoudre d'abord les matchs finalisés la veille, puis lire la calibration mise à jour.
  await refreshYesterdayFeedback(supabase, API_SPORTS_KEY);
  const { data: calibration } = await supabase.from("model_calibration")
    .select("sample_size,home_bias,draw_bias,away_bias,updated_at,mean_brier").eq("id", true).maybeSingle();

  // Vérifier si un coupon existe déjà aujourd'hui
  const { data: existing } = await supabase
    .from("coupons")
    .select("id")
    .eq("match_date", today)
    .neq("status", "void")
    .single();

  if (existing) {
    return json({ message: "Coupon déjà généré aujourd'hui", coupon_id: existing.id });
  }

  // Récupérer les matchs à venir du jour via API-Sports.
  const fixtures = await fetchTodayFixtures();

  if (!fixtures || fixtures.length === 0) {
    return json({ error: "Aucun match trouvé pour aujourd'hui" }, 404);
  }

  // Sélectionner les 4 meilleures sélections
  const selections = await selectBestPicks(fixtures, calibration);

  if (selections.length < 2) {
    return json({ error: "Pas assez de matchs de qualité" }, 422);
  }

  // Calculer la cote totale
  const total_odds = selections.reduce((acc, s) => acc * s.odds, 1);

  // Insérer le coupon
  const { data: coupon, error } = await supabase
    .from("coupons")
    .insert({
      match_date:  today,
      selections:  JSON.stringify(selections.map(({ model_probabilities: _probabilities, model_outcome: _outcome, ...selection }: any) => selection)),
      total_odds:  Math.round(total_odds * 100) / 100,
      min_plan:    "free",
      status:      "pending",
    })
    .select()
    .single();

  if (error) {
    console.error("[Coupons] Insert error:", error);
    return json({ error: "Erreur création coupon" }, 500);
  }

  // Enregistrer des prévisions vérifiables par ID de fixture (les cotes et le score restent privés).
  const forecasts = selections.map((s: any) => ({
    fixture_id: s.fixture_id, match_date: s.match_date, league_id: s.league_id,
    team_a_id: s.team_a_id, team_b_id: s.team_b_id,
    probabilities: s.model_probabilities, predicted_pick: s.model_outcome, source: "coupon",
  }));
  const { error: forecastError } = await supabase.from("model_forecasts").insert(forecasts);
  if (forecastError) console.warn("[Coupons] Feedback forecast non enregistré:", forecastError.message);

  // Publier immédiatement sur Telegram
  await publishToTelegram(supabase, coupon.id);

  return json({
    success:     true,
    coupon_id:   coupon.id,
    selections:  selections.length,
    total_odds:  coupon.total_odds,
    match_date:  today,
    calibration_sample_size: Number(calibration?.sample_size) || 0,
  });
}

// ─────────────────────────────────────────────────────────
// 2. RÉCUPÉRER LES MATCHS DU JOUR
// ─────────────────────────────────────────────────────────
const PRIORITY_LEAGUES = [2, 39, 61, 140, 78, 135, 3];

function footballSeason(date = new Date()) {
  return date.getUTCMonth() >= 6 ? date.getUTCFullYear() : date.getUTCFullYear() - 1;
}

async function apiSports(endpoint: string) {
  try {
    const response = await fetch(`https://v3.football.api-sports.io/${endpoint}`, {
      headers: { "x-apisports-key": API_SPORTS_KEY },
    });
    if (!response.ok) return null;
    const payload = await response.json();
    return payload.response ?? null;
  } catch { return null; }
}

async function fetchFixturesForDate(date: string) {
  const season = footballSeason(new Date(`${date}T12:00:00Z`));
  const results = await Promise.all(PRIORITY_LEAGUES.map(league =>
    apiSports(`fixtures?date=${date}&league=${league}&season=${season}`)
  ));
  return results.flatMap(result => Array.isArray(result) ? result : []);
}

async function fetchTodayFixtures() {
  const today = new Date().toISOString().slice(0, 10);
  const fixtures = await fetchFixturesForDate(today);
  return fixtures.filter((f: any) => ["NS", "TBD"].includes(f.fixture?.status?.short));
}

async function selectBestPicks(fixtures: any[], calibration: any) {
  // Limite le nombre de requêtes API tout en évaluant plusieurs matchs du jour.
  const candidates = fixtures.slice(0, 6);
  const evaluated = await Promise.all(candidates.map(async (fixture: any) => {
    const homeId = fixture.teams?.home?.id, awayId = fixture.teams?.away?.id;
    const leagueId = fixture.league?.id, season = footballSeason(new Date(fixture.fixture?.date || Date.now()));
    if (!homeId || !awayId || !leagueId || !fixture.fixture?.id) return null;
    try {
      const [home, away, oddsData] = await Promise.all([
        apiSports(`teams/statistics?team=${homeId}&league=${leagueId}&season=${season}`),
        apiSports(`teams/statistics?team=${awayId}&league=${leagueId}&season=${season}`),
        apiSports(`odds?fixture=${fixture.fixture.id}&bet=1`),
      ]);
      const hN = Number(home?.fixtures?.played?.total || 0);
      const aN = Number(away?.fixtures?.played?.total || 0);
      if (hN < 3 || aN < 3) return null;
      const hGF = Number(home?.goals?.for?.total?.total || 0) / hN;
      const hGA = Number(home?.goals?.against?.total?.total || 0) / hN;
      const aGF = Number(away?.goals?.for?.total?.total || 0) / aN;
      const aGA = Number(away?.goals?.against?.total?.total || 0) / aN;
      if (![hGF, hGA, aGF, aGA].every(Number.isFinite) || hGF + hGA + aGF + aGA <= 0) return null;

      // Les statistiques de saison intègrent les scores finaux déjà enregistrés, y compris ceux d'hier.
      const xgHome = Math.max(.15, Math.min(4.5, (hGF + aGA) / 2 * 1.08));
      const xgAway = Math.max(.15, Math.min(4.5, (aGF + hGA) / 2 * .92));
      const base = poissonOutcomes(xgHome, xgAway);
      const calibrated = calibrateOutcomes(base, calibration);

      const bookmaker = oddsData?.[0]?.bookmakers?.[0];
      const market = bookmaker?.bets?.find((bet: any) => bet.id === 1 || /match winner/i.test(bet.name || ""));
      const values = market?.values || [];
      const odds = Object.fromEntries(values.map((v: any) => [v.value, Number(v.odd)]));
      const marketImplied = {
        Home: Number.isFinite(odds.Home) && odds.Home > 1 ? 1 / odds.Home : 0,
        Draw: Number.isFinite(odds.Draw) && odds.Draw > 1 ? 1 / odds.Draw : 0,
        Away: Number.isFinite(odds.Away) && odds.Away > 1 ? 1 / odds.Away : 0,
      };
      const margin = marketImplied.Home + marketImplied.Draw + marketImplied.Away;
      if (!margin) return null;
      const model = calibrated.probabilities;
      const options = [
        { label: "Home", outcome: "1", probability: model.home, market: marketImplied.Home / margin, odds: odds.Home },
        { label: "Draw", outcome: "X", probability: model.draw, market: marketImplied.Draw / margin, odds: odds.Draw },
        { label: "Away", outcome: "2", probability: model.away, market: marketImplied.Away / margin, odds: odds.Away },
      ].filter(pick => pick.probability > 0 && Number.isFinite(pick.odds) && pick.odds >= 1.3 && pick.odds <= 3.5)
        .map(pick => ({ ...pick, edge: pick.probability - pick.market }))
        .sort((a, b) => b.edge - a.edge);
      const best = options[0];
      if (!best || best.edge < .02) return null;

      const sample = Math.min(hN, aN);
      const confidence = Math.min(82, Math.round(45 + Math.min(sample, 10) * 2 + Math.min(best.edge * 100, 8) + (calibrated.info.applied ? 4 : 0)));
      return {
        fixture_id: fixture.fixture.id,
        match_date: fixture.fixture.date.slice(0, 10),
        league_id: leagueId, team_a_id: homeId, team_b_id: awayId,
        team_a: fixture.teams.home.name, team_b: fixture.teams.away.name,
        team_a_logo: fixture.teams.home.logo, team_b_logo: fixture.teams.away.logo,
        league: fixture.league.name, league_logo: fixture.league.logo,
        match_time: fixture.fixture.date.slice(11, 16),
        pick: best.label === "Home" ? "Victoire domicile" : best.label === "Away" ? "Victoire extérieur" : "Match nul",
        odds: Math.round(best.odds * 100) / 100,
        confidence,
        reason: `Écart modèle/marché +${(best.edge * 100).toFixed(1)} pts · ${sample} matchs/équipe`,
        model_probabilities: model,
        model_outcome: best.outcome,
      };
    } catch (error) {
      console.warn("[Coupons] Évaluation indisponible pour la fixture", fixture.fixture?.id, error);
      return null;
    }
  }));
  const eligible = evaluated.filter((selection): selection is NonNullable<typeof selection> => selection !== null);
  return eligible.sort((a: any, b: any) => b.confidence - a.confidence).slice(0, 4);
}

// ─────────────────────────────────────────────────────────
// 4. PUBLICATION SUR TELEGRAM
// ─────────────────────────────────────────────────────────
async function publishToTelegram(supabase: any, coupon_id: string) {
  const { data: coupon } = await supabase
    .from("coupons")
    .select("*")
    .eq("id", coupon_id)
    .single();

  if (!coupon) return json({ error: "Coupon introuvable" }, 404);

  const selections = typeof coupon.selections === "string"
    ? JSON.parse(coupon.selections)
    : coupon.selections;

  // Formater le message Telegram (Markdown V2)
  const dateStr = new Date(coupon.match_date).toLocaleDateString("fr-FR", {
    weekday: "long", day: "numeric", month: "long"
  });

  const escMd = (s: string) => s.replace(/[_*[\]()~`>#+\-=|{}.!]/g, "\\$&");

  let msg = `🔮 *BETORACL PRO — COUPON DU JOUR*\n`;
  msg += `📅 ${escMd(dateStr)}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━━\n\n`;

  for (const s of selections) {
    msg += `⚽ *${escMd(s.team_a)} vs ${escMd(s.team_b)}*\n`;
    msg += `🏆 ${escMd(s.league)} · ${s.match_time}\n`;
    msg += `✅ Sélection : *${escMd(s.pick)}*\n`;
    msg += `💰 Cote : *${s.odds}* · Indice de robustesse : ${s.confidence}%\n\n`;
  }

  msg += `━━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `🎯 *COTE TOTALE : ×${coupon.total_odds}*\n`;
  msg += `💵 Mise recommandée : 3\\-5% de ta bankroll\n\n`;

  // Liens bookmakers
  msg += `📌 *Parier maintenant :*\n`;
  for (const bk of BOOKMAKERS) {
    msg += `• [${bk.name}](${bk.url})\n`;
  }

  msg += `\n⚠️ _Jeu responsable — L'Oracle est un outil d'aide, pas une garantie\\._\n`;
  msg += `🔗 [Voir l'analyse complète](https://betoracl\\.pro/analyse)`;

  // Inline keyboard avec liens bookmakers
  const keyboard = {
    inline_keyboard: [
      BOOKMAKERS.slice(0, 2).map(bk => ({ text: `🎲 ${bk.name}`, url: bk.url })),
      BOOKMAKERS.slice(2, 4).map(bk => ({ text: `🎲 ${bk.name}`, url: bk.url })),
      [{ text: "🔮 Analyse complète", url: "https://betoracl.pro/analyse" }],
    ]
  };

  // Envoyer sur Telegram
  let telegramMsgId = null;
  if (TELEGRAM_TOKEN && TELEGRAM_CHAN) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id:      TELEGRAM_CHAN,
          text:         msg,
          parse_mode:   "MarkdownV2",
          reply_markup: keyboard,
          disable_web_page_preview: false,
        }),
      });
      const data = await r.json();
      telegramMsgId = data.result?.message_id;
    } catch (e) {
      console.error("[Telegram] Envoi échoué:", e);
    }
  }

  // Mettre à jour le coupon comme publié
  await supabase
    .from("coupons")
    .update({
      status:          "published",
      telegram_msg_id: telegramMsgId,
      published_at:    new Date().toISOString(),
    })
    .eq("id", coupon_id);

  // Notifier tous les utilisateurs avec plan actif
  await notifyActiveUsers(supabase, coupon);

  return json({
    success:          true,
    coupon_id,
    telegram_sent:    !!telegramMsgId,
    telegram_msg_id:  telegramMsgId,
  });
}

// ─────────────────────────────────────────────────────────
// 5. NOTIFICATIONS PUSH UTILISATEURS
// ─────────────────────────────────────────────────────────
async function notifyActiveUsers(supabase: any, coupon: any) {
  // Récupérer tous les users avec plan actif
  const { data: users } = await supabase
    .from("profiles")
    .select("id, plan")
    .gt("plan_expires_at", new Date().toISOString())
    .neq("plan", "free");

  if (!users?.length) return;

  const notifications = users.map((u: any) => ({
    user_id: u.id,
    type:    "coupon",
    title:   "🔮 Coupon du jour disponible !",
    body:    `${(coupon.selections as any[]).length} sélections · Cote totale ×${coupon.total_odds}`,
    data:    { coupon_id: coupon.id },
  }));

  // Insérer en batch
  await supabase.from("notifications").insert(notifications);
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { ...corsHeaders, "Content-Type": "application/json" }
  });
}
