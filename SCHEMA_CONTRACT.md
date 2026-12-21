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
    rgbUrl: string;
    ndsiOverlayUrl: string;
    thumbnailUrl: string;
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
  previewUrl: string;
}

export interface SatelliteLatest {
  captureId: string;
  capturedAt: string;
  status: SatelliteStatus;
  snowCoveragePct: number;
  cloudCoveragePct: number;
  confidence: number;
  previewUrl: string;
  history: SatelliteHistoryEntry[]; // newest first, maximum 5
}
```

## Paths and sample document

- `satellite_coverage/{captureId}`: full `SatelliteCoverage` record.
- `satellite_latest/{stationId}`: `SatelliteLatest` record.
- `satellite/{stationId}/{captureId}/rgb.png`
- `satellite/{stationId}/{captureId}/ndsi.png`
- `satellite/{stationId}/{captureId}/thumb.jpg`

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
    "rgbUrl": "https://firebasestorage.googleapis.com/...",
    "ndsiOverlayUrl": "https://firebasestorage.googleapis.com/...",
    "thumbnailUrl": "https://firebasestorage.googleapis.com/..."
  },
  "status": "ready",
  "notes": []
}
```

Failed processing attempts are recorded with status `error`, zero-valued
metrics, blank asset URLs, and the error message in `notes`; they also update
`satellite_latest`. They are considered registered for idempotency; remove the
failed coverage document to retry that scene. Retention deletes old coverage
documents and corresponding Storage objects after keeping the newest 30 per
station. `satellite_latest` history is a compact copy of the newest five
successful or failed capture records.
