# Sentinel-2 satellite coverage sync

Independent TypeScript service that discovers recent Sentinel-2 L2A scenes in
Copernicus Data Space Ecosystem (CDSE), processes RGB/NDSI imagery through the
Sentinel Hub Process and Statistical APIs, and publishes images and coverage
records to Firebase Storage and Firestore.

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
latest 14 days, uses 20 m output/aggregation resolution, and retains the most
recent 30 capture documents and their Storage objects per station. Override
these positive numeric defaults with `SEARCH_WINDOW_DAYS`, `RESOLUTION_METERS`,
and `RETENTION_CAPTURES`.

The service selects the newest eligible STAC item and narrows Process/Statistical
API time ranges around its acquisition timestamp. RGB is natural color with
transparent no-data pixels. The NDSI overlay computes `(B03 - B11) / (B03 +
B11)`, masks no-data and SCL cloud/shadow classes (3, 8, 9, 10), and shows pixels
at or above the configured threshold. Statistical metrics report snow and
cloud fractions over valid samples and estimate valid-pixel coverage against
the bbox area. Confidence is `validPixelsPct * (1 - cloudCoveragePct / 100)`.
Captures with less than 1% valid pixels are `no_data`; cloud coverage at least
50% is `cloudy`; otherwise the status is `ready`.

## Secrets and local setup

Create these repository **Actions secrets**:

| Secret | Value |
| --- | --- |
| `CDSE_CLIENT_ID` | OAuth client ID with access to CDSE/Sentinel Hub services |
| `CDSE_CLIENT_SECRET` | Matching OAuth client secret |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Firebase service-account JSON (minified to one line when used in a local `.env`) |
| `FIREBASE_STORAGE_BUCKET` | Firebase Storage bucket name, e.g. `your-project.firebasestorage.app` |

Copy `.env.example` to `.env`, set the same values, then run:

```sh
npm ci
npm run typecheck
npm run lint
npm run sync
```

The `sync` script loads `.env` locally. Never commit `.env` or service-account
credentials. The workflow at `.github/workflows/satellite-sync.yml` runs daily
at 06:30 UTC and can also be started manually with `workflow_dispatch`.
It runs type checking and lint before synchronization.

## Firestore contract

The external app can consume the two collections below; TypeScript interfaces,
field names, statuses, and a sample entry are maintained in
[SCHEMA_CONTRACT.md](./SCHEMA_CONTRACT.md).

- `satellite_coverage/{captureId}` stores one processed scene per station.
  `captureId` is a deterministic SHA-256 ID derived from station ID and STAC
  scene ID. Existing scenes are skipped per station.
- `satellite_latest/{stationId}` stores the latest processed record and up to
  five lightweight history entries. `previewUrl` is the thumbnail download URL.
- Storage objects are written to `satellite/{stationId}/{captureId}/rgb.png`,
  `ndsi.png`, and `thumb.jpg`. URLs contain Firebase download tokens.

Deploy `firestore.indexes.json` with the Firebase CLI so the retention query can
sort captures by station and acquisition time. The service-account identity
needs Firestore read/write and Firebase Storage object create/delete permissions.

## Repository contents

- `src/config/stations.ts`: station bboxes, thresholds, and validated overrides.
- `src/services/cdse.ts`: OAuth, STAC search, Process API, and Statistical API.
- `src/services/firebase.ts`: Firestore idempotency/latest/retention and Storage uploads.
- `src/sync.ts`: scheduled synchronization orchestration.
- `.github/workflows/satellite-sync.yml`: daily/manual GitHub Actions workflow.
- `SCHEMA_CONTRACT.md`: external app data contract.
