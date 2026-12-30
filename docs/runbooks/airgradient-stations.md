# AirGradient stations missing from the world payload

`ingest-airgradient` closing as `error`, or `ingest-aq` as `partial`, with
`airgradient:world: all N configured station(s) are missing` means the source gave us nothing. It is
not a parser bug and a re-run will not fix it. Losing only some stations is still just a `!` line in
the log and `airgradient_missing` in the run's `meta`.

## What happened on 2026-12-28

Times are UTC. Findings are from `stations.last_seen_at`, run logs and live calls made on 2026-12-30.

| station | last seen | what the evidence says |
|---|---|---|
| 84702 Menteng, 156523 Global Jaya, 74891 Ciputat, 77248 Pakubuwono 3 | 12-28 07:00-08:01 | gone within about an hour; WAQI's copy of Ciputat stops at 12-28 07:47 |
| 199980 BMKG 1 | 12-28 07:01 | **still running**: live on AirGradient's map backend, absent from the public API |
| 203332 Sibang Eco Village (Bali) | 12-29 ~07:44 | separate: had been dropping in and out for weeks |
| 84701 Kedoya Utara | between 12-18 and 12-20 | separate: WAQI's copy stops at 12-19 07:37 |

- **Not an API change that we found.** The endpoint, its shape and its size (~3,040 locations) are
  normal, and other Nafas stations (Malang, for example) are still in it.
- **Not re-issued under new ids in the public API.** Nothing in the payload matches the old names or
  coordinates, and `/world/locations/<id>/measures/current` returns 404 for all seven.
- **Most likely withdrawn from the public API on the owner's or AirGradient's side.** Five stations
  the project attributes to Nafas vanished in the same window, and at least one of them never stopped
  measuring. This is an inference: AirGradient does not document what removes a location, and we found
  no announcement. Nafas or AirGradient support could confirm it.

## Checking whether they are back

```
npm run ingest:aq -- --only=airgradient --dry-run
```

It reads the station list in `src/lib/stations.ts`, touches no database, and exits 1 while nothing is
usable. Production uses the active rows in `public.stations`, which can be fewer.

If they return, nothing needs doing until a station has been unseen for `DORMANT_STATION_DAYS` (14).
After that the sweep sets `is_active = false`, and it has to be set back by hand. Once every
AirGradient row is inactive, `ingest-airgradient` keeps failing on purpose with
`no active airgradient stations to poll`.

## The map backend is a second route

`https://map-data.airgradient.com/map/api/v1` (docs at `/docs`) is AirGradient's own keyless map API.
Its catalog marks AirGradient data `allowApiAccess: true`, CC BY-SA 4.0. It is **not used by this
project**, but it matters here for two reasons:

- It serves BMKG 1 (map id `91683129`; map ids differ from the public API's).
- `/locations/{id}/measures/history?measure=pm25&start=&end=&bucketSize=1h` returns hourly history, so
  hours missed by a dropped cron trigger could be recovered. The public API has no equivalent here.

Its `pm25` looks already corrected (Depok: 30.9 against a raw `pm02` of 44.8 minutes earlier). Verify
that before using it, because applying our correction again would bias every value low.

## Finding replacements

`npm run discover:stations` sweeps WAQI only. For AirGradient, filter the world payload by distance.
Check 14 days of map history before choosing: a fresh reading does not show that a station is
representative. Changing stations needs a decision, a migration and the mirror in
`src/lib/stations.ts`.

### Replacements chosen on 2026-12-30

`supabase/migrations/0013_replace_lost_feeds.sql` lists them with distances and what was checked. It
has no effect until it is applied in the Supabase SQL editor. The lost stations are left active, so
they resume by themselves if they come back within 14 days.
