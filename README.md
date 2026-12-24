# Sentinel-2 satellite coverage sync

Independent TypeScript service that discovers recent Sentinel-2 L2A scenes in
Copernicus Data Space Ecosystem (CDSE), calculates coverage metrics through the
Sentinel Hub Statistical API, publishes RGB/NDSI imagery to the orphaned
`assets` branch, and keeps only metadata, metrics, and URLs in Firestore.

## Stations and processing defaults

The configured stations in `src/config/stations.ts` are `san-isidro`,
`fuentes-de-invierno`, and `valgrande-pajares`. Their bbox values are WGS84
`[minLng, minLat, maxLng, maxLat]`; the initial bounding boxes are approximate
ski-area extents and can be overridden without changing source:

```json
{
  "san-isidro": [-5.39, 43.02, -5.32, 43.08],
  "fuentes-de-invierno": [-5.40, 43.04, -5.33, 43.10],
  "valgrande-pajares": [-5.82, 42.96, -5.72, 43.03]
}
```

Set that JSON as `STATION_BBOXES_JSON`. Each station has an NDSI snow threshold
of `0.42` and maximum catalog cloud cover of `85%`. The service searches the
latest 14 days, uses 20 m aggregation resolution, and retains the most recent
30 capture documents per station. Override these positive numeric defaults
with `SEARCH_WINDOW_DAYS`, `RESOLUTION_METERS`, and `RETENTION_CAPTURES`.

The service searches the Sentinel Hub Catalog, so acquisition timestamps match
the Process and Statistical APIs. It tries eligible scenes newest first within
a two-minute interval around the catalog timestamp. RGB images without any
visible color are rejected before publication and the next scene is tried.
An already validated capture stops the search. NDSI can legitimately be fully
transparent when no pixels meet the snow threshold. RGB is natural color with
transparent no-data pixels. The NDSI overlay computes `(B03 - B11) / (B03 +
B11)`, masks no-data and SCL cloud/shadow classes (3, 8, 9, 10), and shows pixels
at or above the configured threshold. Statistical metrics report snow and cloud
fractions over valid samples and estimate valid-pixel coverage against the bbox
area, excluding the Statistical API's no-data samples. Confidence is
`validPixelsPct * (1 - cloudCoveragePct / 100)`. Captures
with less than 1% valid pixels are `no_data`; cloud coverage at least 50% is
`cloudy`; otherwise the status is `ready`. High-cloud captures include a note
with the measured percentage.

The Statistical API request uses the documented `aggregation.resx` and
`aggregation.resy` fields and places its evalscript inside `aggregation`.
Because station bounds are CRS84, the 20 m target resolution is converted to
degrees for those fields; sending 20 directly would mean 20 degrees per pixel.

The worker processes stations sequentially with a 1.5-second pause between
them. CDSE Process/Statistical API calls retry HTTP `429`, `502`, `503`, and
`504` responses up to four times with exponential backoff and jitter; a
`Retry-After` delay is honored up to 60 seconds. OAuth token requests and
non-retryable responses are not retried by this helper.

## Asset publication

The workflow uses `GITHUB_REPOSITORY` to construct image URLs. For local runs,
set `ASSETS_REPOSITORY=owner/repo` in `.env`; it is also the fallback when the
CI variable is unavailable. The publisher fetches or creates an orphaned
`assets` branch, writes images to
`satellite/{stationId}/{captureId}/{rgb.png,ndsi.png,thumb.jpg}`, and retains
only captures referenced by valid `satellite_latest` records/history (up to
five per station). Firestore coverage records have a separate 30-capture
retention. The publisher pushes one commit for the run; if there are no new
captures, it does not create a commit or push.

Old capture records without `imageValidated: true` are eligible for
reprocessing. The worker also retries unverified captures referenced by the
latest record and its history when those scenes are eligible and still within
the catalog search window; missing or failed repairs are logged. Increase
`SEARCH_WINDOW_DAYS` for older scenes when needed. A repaired capture keeps
its ID, and its image URLs use `?v=2` to avoid cached earlier images. Older
repairs do not replace a newer validated latest capture.

The repository must be public for unauthenticated consumers to load these
`raw.githubusercontent.com` URLs. The GitHub Actions job has `contents: write`
permission; local publication requires an authenticated `origin` remote with
branch-write permission.

## Secrets and local setup

Create these repository **Actions secrets**:

| Secret | Value |
| --- | --- |
| `CDSE_CLIENT_ID` | OAuth client ID with access to CDSE/Sentinel Hub services |
| `CDSE_CLIENT_SECRET` | Matching OAuth client secret |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Firebase service-account JSON (minified to one line when used in a local `.env`) |

Copy `.env.example` to `.env`, set the same values, then run:

```sh
npm ci
npm run typecheck
npm run lint
node --import tsx --test
npm run sync
```

The `sync` script loads `.env` locally. Never commit `.env` or service-account
credentials. The workflow at `.github/workflows/satellite-sync.yml` runs at 06:30, 12:30,
and 19:30 UTC and can also be started manually with `workflow_dispatch`.
It runs type checking, lint, and imagery tests before synchronization.

## Firestore contract

The external app can consume the collections below; TypeScript interfaces,
field names, statuses, and a sample entry are maintained in
[SCHEMA_CONTRACT.md](./SCHEMA_CONTRACT.md).

- `satellite_coverage/{captureId}` stores one processed scene per station.
  `captureId` is a deterministic SHA-256 ID derived from station ID and STAC
  scene ID. Previously validated scenes are skipped per station.
- `satellite_latest/{stationId}` stores the latest processed record and up to
  five lightweight history entries. Image fields contain raw URLs to the
  corresponding files in the `assets` branch.
- `satellite_attempts/{attemptId}` appends successful and failed worker
  attempts with status, timestamp, scene ID, and notes. Failed attempts never
  replace the last valid `satellite_latest` document.

`SatelliteAttempt.status` is the worker result (`ok` or `error`); the
`satellite_latest.status` field remains the coverage classification
(`ready`/`cloudy`/`no_data`) for compatibility.

Station-level failures are recorded in `satellite_attempts`. If at least one
valid capture is published and persisted, isolated station failures are logged
as a partial run and do not fail the job. If stations fail and no valid capture
is produced, the job exits non-zero. Failures publishing the branch or saving
Firestore metadata always fail the job. A run with no eligible new scenes is
not considered a failure.

Deploy `firestore.indexes.json` with the Firebase CLI so the retention query can
sort captures by station and acquisition time. The service-account identity
needs Firestore read/write permissions.

The app should render a latest capture only when `captureId` is present and
both `assets.rgbUrl` and `previewUrl` are valid URLs. If not, show a pending or
previous-capture state instead of defaulting missing snow metrics to `0%`.

## Repository contents

- `src/config/stations.ts`: station bboxes, thresholds, and validated overrides.
- `src/services/cdse.ts`: OAuth, STAC search, Process API, and Statistical API.
- `src/services/assetsBranch.ts`: orphan-branch creation, image publication, and retention.
- `src/services/firebase.ts`: Firestore idempotency/latest/retention.
- `src/sync.ts`: scheduled synchronization orchestration.
- `.github/workflows/satellite-sync.yml`: daily/manual GitHub Actions workflow.
- `SCHEMA_CONTRACT.md`: external app data contract.
