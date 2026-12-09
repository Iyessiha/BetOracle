function previousUtcDate(daysAgo = 1) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - daysAgo);
  return date.toISOString().slice(0, 10);
}

async function apiSports(fixtureId: number, apiKey: string) {
  try {
    const response = await fetch(`https://v3.football.api-sports.io/fixtures?id=${fixtureId}`, {
      headers: { "x-apisports-key": apiKey },
    });
    if (!response.ok) return null;
    const payload = await response.json();
    return payload.response?.[0] ?? null;
  } catch { return null; }
}

/**
 * Resolve only fixtures that the model previously forecasted, using exact provider IDs.
 * Looking back seven days also catches postponed matches that became final after yesterday.
 */
export async function refreshYesterdayFeedback(supabase: any, apiKey: string) {
  if (!apiKey) return;
  const yesterday = previousUtcDate();
  try {
    const { data: alreadySynced, error: syncReadError } = await supabase
      .from("model_feedback_syncs").select("sync_date").eq("sync_date", yesterday).maybeSingle();
    if (syncReadError) {
      console.warn("[Model feedback] Migration 007 absente ou table inaccessible:", syncReadError.message);
      return;
    }
    if (alreadySynced) return;

    const { data: pending, error: pendingError } = await supabase
      .from("model_forecasts")
      .select("fixture_id")
      .gte("match_date", previousUtcDate(7))
      .lte("match_date", yesterday)
      .is("actual_home_goals", null)
      .limit(1000);
    if (pendingError) {
      console.warn("[Model feedback] Prévisions en attente indisponibles:", pendingError.message);
      return;
    }

    const fixtureIds: number[] = [...new Set<number>((pending || []).map((row: any) => Number(row.fixture_id)).filter((id: number) => Number.isInteger(id)))].slice(0, 60);
    const fixtures = await Promise.all(fixtureIds.map(id => apiSports(id, apiKey)));
    const results = fixtures.filter((fixture: any) =>
      fixture && ["FT", "AET", "PEN"].includes(fixture.fixture?.status?.short)
      && Number.isInteger(fixture.goals?.home)
      && Number.isInteger(fixture.goals?.away)
    ).map((fixture: any) => ({
      fixture_id: fixture.fixture.id,
      home_goals: fixture.goals.home,
      away_goals: fixture.goals.away,
    }));

    const { data, error } = await supabase.rpc("resolve_model_feedback", { p_results: results });
    if (error) {
      console.warn("[Model feedback] Résolution impossible:", error.message);
      return;
    }
    const { error: markError } = await supabase.from("model_feedback_syncs").upsert({
      sync_date: yesterday,
      resolved_fixtures: results.length,
      resolved_forecasts: Number(data?.resolved_forecasts) || 0,
    }, { onConflict: "sync_date" });
    if (markError) console.warn("[Model feedback] Date de synchronisation non mémorisée:", markError.message);
    console.info("[Model feedback] Résultats finaux appliqués:", data);
  } catch (error) {
    console.warn("[Model feedback] Résultats de la veille indisponibles:", error);
  }
}
