import type { Bbox } from "./config/stations.js";

export type CaptureStatus = "ready" | "cloudy" | "no_data" | "error";
export type CaptureResultStatus = "ok" | "error";

export interface SatelliteAttempt {
  stationId: string;
  status: CaptureResultStatus;
  attemptedAt: string;
  sceneId: string | null;
  notes: string[];
}

export interface CoverageMetrics {
  snowCoveragePct: number;
  cloudCoveragePct: number;
  validPixelsPct: number;
  ndsiThreshold: number;
  confidence: number;
}

export interface CoverageAssets {
  rgbUrl: string | null;
  ndsiOverlayUrl: string | null;
  thumbnailUrl: string | null;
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
  metrics: CoverageMetrics;
  assets: CoverageAssets;
  status: CaptureStatus;
  notes: string[];
}

export interface SatelliteHistoryEntry {
  captureId: string;
  capturedAt: string;
  status: CaptureStatus;
  snowCoveragePct: number;
  cloudCoveragePct: number;
  confidence: number;
  previewUrl: string | null;
}

export interface SatelliteLatest {
  captureId: string;
  capturedAt: string;
  status: CaptureStatus;
  snowCoveragePct: number;
  cloudCoveragePct: number;
  confidence: number;
  previewUrl: string | null;
  history: SatelliteHistoryEntry[];
}
