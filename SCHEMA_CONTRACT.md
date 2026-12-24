# Firestore contract for the external app

Firestore documents are written in camelCase. All percentages and confidence
values are numbers from `0` to `100`; timestamps are ISO-8601 UTC strings.

```ts
export type SatelliteStatus = "ready" | "cloudy" | "no_data" | "error";
export type SatelliteAttemptStatus = "ok" | "error";
export type Bbox = [minLng: number, minLat: number, maxLng: number, maxLat: number];

export interface SatelliteAttempt {
  stationId: string;
  status: SatelliteAttemptStatus;
  attemptedAt: string;
  sceneId: string | null;
  notes: string[];
}

export interface SatelliteCoverage {
  stationId: string;
  provider: "cdse-sentinel-2";
  collection: "sentinel-2-l2a";
  sceneId: string;
  capturedAt: string;
  processedAt: string;
  bbox: Bbox;
  resolutionMeters: number;
  imageValidated: true;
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
- `satellite_attempts/{attemptId}`: `SatelliteAttempt` history entry.

Successful capture records contain raw URLs to the `assets` branch. Failed
captures have `null` image URLs. The repository must be public for clients to
load these URLs without GitHub authentication.

New records have `imageValidated: true` after the RGB image is checked for
visible color. Older records may not have this field and are reprocessed when
their scenes are available within the configured search window.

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
  "imageValidated": true,
  "metrics": {
    "snowCoveragePct": 63.2,
    "cloudCoveragePct": 8.1,
    "validPixelsPct": 96.4,
    "ndsiThreshold": 0.42,
    "confidence": 88.6
  },
  "assets": {
    "rgbUrl": "https://raw.githubusercontent.com/<owner>/<repo>/assets/satellite/san-isidro/<captureId>/rgb.png?v=2",
    "ndsiOverlayUrl": "https://raw.githubusercontent.com/<owner>/<repo>/assets/satellite/san-isidro/<captureId>/ndsi.png?v=2",
    "thumbnailUrl": "https://raw.githubusercontent.com/<owner>/<repo>/assets/satellite/san-isidro/<captureId>/thumb.jpg?v=2"
  },
  "status": "ready",
  "notes": []
}
```

`satellite_attempts` uses `status: "ok"` for a fully processed and published
capture and `status: "error"` for a failed attempt. Each record includes
`attemptedAt`, `sceneId` (or `null` when scene discovery failed), and `notes`.
Failed attempts do not create an error capture document and do not overwrite
`satellite_latest`, so the last valid capture and its URLs remain available.
Successful attempts are written to `satellite_coverage` and update
`satellite_latest` only when the processing result is `"ok"` and valid RGB and
thumbnail URLs are present. The persisted capture `status` remains one of
`ready`, `cloudy`, or `no_data`; it describes coverage, not worker success.
The app should use `satellite_attempts.status` for the worker result and should
not expect `satellite_latest.status` to equal `"ok"`.

The app should not interpret missing metrics as zero snow. Render a capture
only when `captureId` exists and both `assets.rgbUrl` and `previewUrl` are
non-empty valid URLs; otherwise show a pending/previous-capture state. The
`satellite_latest` history remains a compact copy of the newest five valid
captures.

Retention deletes old coverage documents after keeping the newest 30 per
station. The image publisher retains only valid capture IDs present in
`satellite_latest` and its history (up to five); it does not use
`satellite_attempts` to decide which image folders to delete. It creates a
commit and pushes only when new captures result in changed files.

When some stations fail but at least one valid capture is published and
persisted, the run is treated as a successful partial run. When station
failures leave no valid captures, the worker exits non-zero. Branch publishing
or Firestore persistence failures also fail the job.
