import type { Bbox } from "./config/stations.js";

export type CaptureStatus = "ready" | "cloudy" | "no_data" | "error";

export interface CoverageMetrics {
  snowCoveragePct: number;
  cloudCoveragePct: number;
  validPixelsPct: number;
  ndsiThreshold: number;
  confidence: number;
}

export interface CoverageAssets {
  rgbUrl: string;
  ndsiOverlayUrl: string;
  thumbnailUrl: string;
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
  previewUrl: string;
}

export interface SatelliteLatest {
  captureId: string;
  capturedAt: string;
  status: CaptureStatus;
  snowCoveragePct: number;
  cloudCoveragePct: number;
  confidence: number;
  previewUrl: string;
  history: SatelliteHistoryEntry[];
}
