-- ===========================================================================
-- 0013 — replacement feeds for Jakarta Central/South/West, BSD and Bali.
--
-- APPLY ANY TIME, before or after the code merge. Production ingest reads its
-- stations from this table, so the next ingest-aq run picks these up.
--
-- WHY
-- On 2026-12-28 the Nafas AirGradient stations left the public API, and WAQI
-- 8294 Kemayoran had been silent since 2026-12-06. That left Central, South,
-- West and BSD with no live feed, and Bali with one. Diagnosis:
-- docs/runbooks/airgradient-stations.md.
--
-- WHAT WAS CHECKED, 2026-12-30
-- Every WAQI feed below returned a PM2.5 reading under an hour old, attributed
-- to KLHK. Their longer-term uptime is NOT known: WAQI has no history endpoint.
-- 203997 reported in all 336 of the preceding 336 hours on AirGradient's map
-- backend. Coordinates are copied from the feeds, not typed by hand.
--
-- Distance from each location's anchor:
--   jakarta-central  waqi -416842   GBK               4.7 km  (seeded in 0004,
--                                                     since deactivated)
--   jakarta-south    waqi -3526639  Pondok Aren       7.9 km
--   jakarta-west     waqi -515941   Karang Tengah     7.5 km
--   bsd              waqi -472477   Curug            11.6 km
--   bali-denpasar    ag   203997    Shiva Industries  2.1 km
--
-- Pondok Aren is administratively South Tangerang, like BSD. It serves Jakarta
-- South because it is nearer to that anchor (7.9 km against 10.3 km), and South
-- has no closer usable feed while BSD does have Curug.
--
-- NOTHING IS DEACTIVATED. The lost stations stay active, so they resume by
-- themselves if they return within DORMANT_STATION_DAYS; after that the sweep
-- in ingest/aq.ts retires them.
-- ===========================================================================

begin;

insert into public.stations (location_id, source, source_station_id, name, network, lat, lon, is_active)
select l.id, v.source, v.source_station_id, v.name, v.network, v.lat, v.lon, true
from (values
  ('jakarta-central', 'waqi',        '-416842',  'Jakarta GBK',                    'klhk', -6.215500, 106.803001),
  ('jakarta-south',   'waqi',        '-3526639', 'Pondok Aren, South Tangerang',   'klhk', -6.270390, 106.739998),
  ('jakarta-west',    'waqi',        '-515941',  'Karang Tengah, Tangerang',       'klhk', -6.209840, 106.705002),
  ('bsd',             'waqi',        '-472477',  'Curug, Tangerang Regency',       'klhk', -6.247790, 106.563004),
  ('bali-denpasar',   'airgradient', '203997',   'Shiva Industries, Denpasar',     null,   -8.6418293, 115.1994208)
) as v (location_slug, source, source_station_id, name, network, lat, lon)
join public.locations l on l.slug = v.location_slug
on conflict (source, source_station_id) do update set
  location_id  = excluded.location_id,
  name         = excluded.name,
  network      = excluded.network,
  lat          = excluded.lat,
  lon          = excluded.lon,
  is_active    = true,
  -- Restart the dormancy clock when reviving a station. The sweep falls back to
  -- `last_seen_at`, so GBK's old value would get it deactivated again by the
  -- first run in which its feed happened to error or lack a PM2.5 value.
  last_seen_at = case when stations.is_active then stations.last_seen_at else now() end;

-- ---------------------------------------------------------------------------
-- The measurement basis changes, so say so on the fitted model (as 0006 did).
-- Any earlier note is kept after the new one. Bali has no fitted coefficients.
-- Annotation keys only: predict.ts reads neither.
-- ---------------------------------------------------------------------------
update public.model_coefficients mc
set stats = mc.stats
  || jsonb_build_object(
       'station_mix_changed_at', current_date,
       'station_mix_note',
         'Lost feeds replaced (migration 0013). daily_aq for this location rests on '
         || 'different, more distant stations from this date, so the ground-truth series '
         || 'may step. Scores and MAE spanning this date compare two measurement bases.'
         || coalesce(' Earlier (' || (mc.stats ->> 'station_mix_changed_at') || '): '
                     || (mc.stats ->> 'station_mix_note'), '')
     )
from public.locations l
where l.id = mc.location_id
  and mc.is_active
  and l.slug in ('jakarta-central', 'jakarta-south', 'jakarta-west', 'bsd')
  -- Re-running must not stack the note on itself.
  and coalesce(mc.stats ->> 'station_mix_note', '') not like '%migration 0013%';

commit;

-- ---------------------------------------------------------------------------
-- Verification — expect five rows, all active. After the next ingest-aq run,
-- `last_seen_at` should be within a few hours for each.
-- ---------------------------------------------------------------------------
-- select l.slug, s.source, s.source_station_id, s.name, s.is_active, s.last_seen_at
-- from public.stations s
-- join public.locations l on l.id = s.location_id
-- where (s.source, s.source_station_id) in (
--   ('waqi', '-416842'), ('waqi', '-3526639'), ('waqi', '-515941'),
--   ('waqi', '-472477'), ('airgradient', '203997'))
-- order by l.slug;
