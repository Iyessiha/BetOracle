-- Feedback supervisé des prévisions : résultats API-Sports, score de Brier
-- et calibration prudente des probabilités à partir des matchs réellement terminés.

create table if not exists public.model_forecasts (
  id                  uuid primary key default gen_random_uuid(),
  fixture_id          bigint not null,
  match_date          date not null,
  league_id           integer not null,
  team_a_id           integer not null,
  team_b_id           integer not null,
  probabilities       jsonb not null check (jsonb_typeof(probabilities) = 'object'),
  predicted_pick      text,
  source              text not null check (source in ('oracle', 'coupon')),
  actual_home_goals   smallint check (actual_home_goals is null or actual_home_goals >= 0),
  actual_away_goals   smallint check (actual_away_goals is null or actual_away_goals >= 0),
  brier_score         numeric(8,6),
  created_at          timestamptz not null default now(),
  resolved_at         timestamptz,
  constraint model_forecasts_probabilities_valid check (
    coalesce((probabilities->>'home')::numeric between 0 and 1, false)
    and coalesce((probabilities->>'draw')::numeric between 0 and 1, false)
    and coalesce((probabilities->>'away')::numeric between 0 and 1, false)
    and abs((probabilities->>'home')::numeric + (probabilities->>'draw')::numeric + (probabilities->>'away')::numeric - 1) <= 0.02
  )
);

create index if not exists idx_model_forecasts_fixture
  on public.model_forecasts (fixture_id, created_at desc);
create index if not exists idx_model_forecasts_resolved
  on public.model_forecasts (resolved_at desc) where resolved_at is not null;
create index if not exists idx_model_forecasts_pending_date
  on public.model_forecasts (match_date desc, fixture_id) where actual_home_goals is null;

create table if not exists public.model_calibration (
  id              boolean primary key default true check (id),
  sample_size     integer not null default 0 check (sample_size >= 0),
  home_bias       numeric(8,6) not null default 0,
  draw_bias       numeric(8,6) not null default 0,
  away_bias       numeric(8,6) not null default 0,
  mean_brier      numeric(8,6),
  window_days     integer not null default 120,
  updated_at      timestamptz not null default now()
);

create table if not exists public.model_feedback_syncs (
  sync_date           date primary key,
  resolved_fixtures   integer not null default 0,
  resolved_forecasts  integer not null default 0,
  created_at          timestamptz not null default now()
);

alter table public.model_forecasts enable row level security;
alter table public.model_calibration enable row level security;
alter table public.model_feedback_syncs enable row level security;
revoke all on public.model_forecasts, public.model_calibration, public.model_feedback_syncs from public, anon, authenticated;
grant all on public.model_forecasts, public.model_calibration, public.model_feedback_syncs to service_role;

-- Called by the coupon generator once daily after API-Sports has final scores.
-- It only resolves forecasts with an exact API-Sports fixture ID; no fuzzy team-name matching.
create or replace function public.resolve_model_feedback(p_results jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_result jsonb;
  v_resolved integer := 0;
  v_rows integer := 0;
  v_samples integer := 0;
  v_home_bias numeric := 0;
  v_draw_bias numeric := 0;
  v_away_bias numeric := 0;
  v_mean_brier numeric;
begin
  if jsonb_typeof(p_results) is distinct from 'array' then
    raise exception 'p_results must be a JSON array';
  end if;

  for v_result in select value from jsonb_array_elements(p_results)
  loop
    if coalesce(v_result->>'fixture_id', '') !~ '^[0-9]+$'
      or coalesce(v_result->>'home_goals', '') !~ '^[0-9]+$'
      or coalesce(v_result->>'away_goals', '') !~ '^[0-9]+$' then
      continue;
    end if;

    update public.model_forecasts f
    set actual_home_goals = (v_result->>'home_goals')::smallint,
        actual_away_goals = (v_result->>'away_goals')::smallint,
        brier_score = round((
          power((f.probabilities->>'home')::numeric - case when (v_result->>'home_goals')::integer > (v_result->>'away_goals')::integer then 1 else 0 end, 2)
          + power((f.probabilities->>'draw')::numeric - case when (v_result->>'home_goals')::integer = (v_result->>'away_goals')::integer then 1 else 0 end, 2)
          + power((f.probabilities->>'away')::numeric - case when (v_result->>'home_goals')::integer < (v_result->>'away_goals')::integer then 1 else 0 end, 2)
        ) / 3, 6),
        resolved_at = now()
    where f.fixture_id = (v_result->>'fixture_id')::bigint
      and f.actual_home_goals is null
      and f.actual_away_goals is null;
    get diagnostics v_rows = row_count;
    v_resolved := v_resolved + v_rows;
  end loop;

  -- One latest forecast per fixture avoids overweighting popular matches.
  with latest as (
    select distinct on (f.fixture_id)
      f.fixture_id,
      (f.probabilities->>'home')::numeric as p_home,
      (f.probabilities->>'draw')::numeric as p_draw,
      (f.probabilities->>'away')::numeric as p_away,
      f.actual_home_goals,
      f.actual_away_goals,
      f.brier_score
    from public.model_forecasts f
    where f.resolved_at >= now() - interval '120 days'
      and f.actual_home_goals is not null
      and f.actual_away_goals is not null
    order by f.fixture_id, f.created_at desc, f.id desc
  ), residuals as (
    select
      case when actual_home_goals > actual_away_goals then 1::numeric else 0::numeric end - p_home as e_home,
      case when actual_home_goals = actual_away_goals then 1::numeric else 0::numeric end - p_draw as e_draw,
      case when actual_home_goals < actual_away_goals then 1::numeric else 0::numeric end - p_away as e_away,
      brier_score
    from latest
  )
  select count(*)::integer, coalesce(avg(e_home), 0), coalesce(avg(e_draw), 0),
         coalesce(avg(e_away), 0), avg(brier_score)
    into v_samples, v_home_bias, v_draw_bias, v_away_bias, v_mean_brier
  from residuals;

  if v_samples > 0 then
    insert into public.model_calibration
      (id, sample_size, home_bias, draw_bias, away_bias, mean_brier, window_days, updated_at)
    values (true, v_samples, v_home_bias, v_draw_bias, v_away_bias, v_mean_brier, 120, now())
    on conflict (id) do update set
      sample_size = excluded.sample_size,
      home_bias = excluded.home_bias,
      draw_bias = excluded.draw_bias,
      away_bias = excluded.away_bias,
      mean_brier = excluded.mean_brier,
      window_days = excluded.window_days,
      updated_at = excluded.updated_at;
  end if;

  return jsonb_build_object(
    'resolved_forecasts', v_resolved,
    'sample_size', v_samples,
    'home_bias', round(v_home_bias, 6),
    'draw_bias', round(v_draw_bias, 6),
    'away_bias', round(v_away_bias, 6),
    'mean_brier', v_mean_brier
  );
end;
$$;

revoke all on function public.resolve_model_feedback(jsonb) from public, anon, authenticated;
grant execute on function public.resolve_model_feedback(jsonb) to service_role;
