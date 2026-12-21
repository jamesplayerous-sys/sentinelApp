# Firestore contract for the external app

Firestore documents are written in camelCase. All percentages and confidence
values are numbers from `0` to `100`; timestamps are ISO-8601 UTC strings.

```ts
export type SatelliteStatus = "ready" | "cloudy" | "no_data" | "error";
export type Bbox = [minLng: number, minLat: number, maxLng: number, maxLat: number];

export interface SatelliteCoverage {
  stationId: string;
  provider: "cdse-sentinel-2";
  collection: "sentinel-2-l2a";
  sceneId: string;
  capturedAt: string;
  processedAt: string;
  bbox: Bbox;
  resolutionMeters: number;
  metrics: {
    snowCoveragePct: number;
    cloudCoveragePct: number;
    validPixelsPct: number;
    ndsiThreshold: number;
    confidence: number;
  };
  assets: {
    rgbUrl: string | null;
    ndsiOverlayUrl: string | null;
    thumbnailUrl: string | null;
  };
  status: SatelliteStatus;
  notes: string[];
}

export interface SatelliteHistoryEntry {
  captureId: string;
  capturedAt: string;
  status: SatelliteStatus;
  snowCoveragePct: number;
  cloudCoveragePct: number;
  confidence: number;
  previewUrl: string | null;
}

export interface SatelliteLatest {
  captureId: string;
  capturedAt: string;
  status: SatelliteStatus;
  snowCoveragePct: number;
  cloudCoveragePct: number;
  confidence: number;
  previewUrl: string | null;
  history: SatelliteHistoryEntry[]; // newest first, maximum 5
}
```

## Collections and sample document

- `satellite_coverage/{captureId}`: full `SatelliteCoverage` record.
- `satellite_latest/{stationId}`: `SatelliteLatest` record.

Successful capture records contain raw URLs to the `assets` branch. Failed
captures have `null` image URLs. The repository must be public for clients to
load these URLs without GitHub authentication.

```json
{
  "stationId": "san-isidro",
  "provider": "cdse-sentinel-2",
  "collection": "sentinel-2-l2a",
  "sceneId": "STAC-item-id",
  "capturedAt": "2026-12-20T10:42:11Z",
  "processedAt": "2026-12-21T06:30:18Z",
  "bbox": [-5.39, 43.02, -5.32, 43.08],
  "resolutionMeters": 20,
  "metrics": {
    "snowCoveragePct": 63.2,
    "cloudCoveragePct": 8.1,
    "validPixelsPct": 96.4,
    "ndsiThreshold": 0.42,
    "confidence": 88.6
  },
  "assets": {
    "rgbUrl": "https://raw.githubusercontent.com/<owner>/<repo>/assets/satellite/san-isidro/<captureId>/rgb.png",
    "ndsiOverlayUrl": "https://raw.githubusercontent.com/<owner>/<repo>/assets/satellite/san-isidro/<captureId>/ndsi.png",
    "thumbnailUrl": "https://raw.githubusercontent.com/<owner>/<repo>/assets/satellite/san-isidro/<captureId>/thumb.jpg"
  },
  "status": "ready",
  "notes": []
}
```

Failed processing attempts are recorded with status `error`, zero-valued
metrics, null asset URLs, and the error message in `notes`; they also update
`satellite_latest`. They are considered registered for idempotency; remove the
failed coverage document to retry that scene. Retention deletes old coverage
documents after keeping the newest 30 per station. `satellite_latest` history
is a compact copy of the newest five successful or failed capture records.
The image publisher applies the same per-station retention in the `assets`
branch. It creates a commit and pushes only when new captures result in changed
files.
