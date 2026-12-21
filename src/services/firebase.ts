import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import type { StationConfig } from "../config/stations.js";
import type {
  CaptureStatus,
  SatelliteCoverage,
  SatelliteHistoryEntry,
  SatelliteLatest,
} from "../types.js";
import type { Scene } from "./cdse.js";

interface CaptureReference {
  captureId: string;
  capturedAt: string;
}

export class FirebaseStore {
  private readonly db;

  constructor(serviceAccountJson: string) {
    const serviceAccount = JSON.parse(serviceAccountJson) as {
      project_id?: string;
      client_email?: string;
      private_key?: string;
    };
    if (!serviceAccount.project_id || !serviceAccount.client_email || !serviceAccount.private_key) {
      throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is missing required service-account fields.");
    }

    const credentials = {
      projectId: serviceAccount.project_id,
      clientEmail: serviceAccount.client_email,
      privateKey: serviceAccount.private_key,
    };
    const app =
      getApps()[0] ??
      initializeApp({
        credential: cert(credentials),
      });
    this.db = getFirestore(app);
  }

  async hasScene(stationId: string, sceneId: string): Promise<boolean> {
    const existing = await this.db
      .collection("satellite_coverage")
      .where("sceneId", "==", sceneId)
      .get();
    return existing.docs.some((document) => document.get("stationId") === stationId);
  }

  async recordCapture(captureId: string, coverage: SatelliteCoverage): Promise<void> {
    await this.db.collection("satellite_coverage").doc(captureId).set(coverage);
  }

  async recordFailure(
    captureId: string,
    station: StationConfig,
    scene: Scene,
    resolutionMeters: number,
    error: unknown,
  ): Promise<SatelliteCoverage> {
    const record: SatelliteCoverage = {
      stationId: station.id,
      provider: "cdse-sentinel-2",
      collection: "sentinel-2-l2a",
      sceneId: scene.id,
      capturedAt: scene.capturedAt,
      processedAt: new Date().toISOString(),
      bbox: station.bbox,
      resolutionMeters,
      metrics: {
        snowCoveragePct: 0,
        cloudCoveragePct: scene.cloudCoverPct,
        validPixelsPct: 0,
        ndsiThreshold: station.ndsiThreshold,
        confidence: 0,
      },
      assets: { rgbUrl: null, ndsiOverlayUrl: null, thumbnailUrl: null },
      status: "error",
      notes: [error instanceof Error ? error.message : String(error)],
    };
    await this.recordCapture(captureId, record);
    return record;
  }

  async updateLatest(
    stationId: string,
    captureId: string,
    coverage: SatelliteCoverage,
  ): Promise<void> {
    const ref = this.db.collection("satellite_latest").doc(stationId);
    const currentSnapshot = await ref.get();
    const current = currentSnapshot.data() as SatelliteLatest | undefined;
    const entry: SatelliteHistoryEntry = {
      captureId,
      capturedAt: coverage.capturedAt,
      status: coverage.status,
      snowCoveragePct: coverage.metrics.snowCoveragePct,
      cloudCoveragePct: coverage.metrics.cloudCoveragePct,
      confidence: coverage.metrics.confidence,
      previewUrl: coverage.assets.thumbnailUrl,
    };
    const history = [entry, ...(current?.history ?? [])]
      .filter((item, index, entries) => entries.findIndex((value) => value.captureId === item.captureId) === index)
      .slice(0, 5);

    const latest: SatelliteLatest = {
      captureId,
      capturedAt: coverage.capturedAt,
      status: coverage.status,
      snowCoveragePct: coverage.metrics.snowCoveragePct,
      cloudCoveragePct: coverage.metrics.cloudCoveragePct,
      confidence: coverage.metrics.confidence,
      previewUrl: coverage.assets.thumbnailUrl,
      history,
    };
    await ref.set(latest);
  }

  async pruneStation(stationId: string, retentionCount: number): Promise<void> {
    const captures = await this.db
      .collection("satellite_coverage")
      .where("stationId", "==", stationId)
      .get();
    const ordered = captures.docs
      .map((document) => ({
        document,
        captureId: document.id,
        capturedAt: String(document.get("capturedAt")),
      }))
      .sort(compareCaptures);
    const stale = ordered.slice(retentionCount);
    for (let offset = 0; offset < stale.length; offset += 400) {
      const batch = this.db.batch();
      const page = stale.slice(offset, offset + 400);
      for (const capture of page) {
        batch.delete(capture.document.ref);
      }
      await batch.commit();
    }
  }

  async retainedCaptureIds(
    stationId: string,
    additions: readonly CaptureReference[],
    retentionCount: number,
  ): Promise<Set<string>> {
    const existing = await this.db
      .collection("satellite_coverage")
      .where("stationId", "==", stationId)
      .get();
    const captures = new Map<string, CaptureReference>();
    for (const document of existing.docs) {
      captures.set(document.id, {
        captureId: document.id,
        capturedAt: String(document.get("capturedAt")),
      });
    }
    for (const addition of additions) captures.set(addition.captureId, addition);
    return new Set(
      [...captures.values()]
        .sort(compareCaptures)
        .slice(0, retentionCount)
        .map((capture) => capture.captureId),
    );
  }
}

function compareCaptures(a: CaptureReference, b: CaptureReference): number {
  return Date.parse(b.capturedAt) - Date.parse(a.capturedAt) || a.captureId.localeCompare(b.captureId);
}

export function statusForMetrics(
  cloudCoveragePct: number,
  validPixelsPct: number,
): CaptureStatus {
  if (validPixelsPct < 1) return "no_data";
  if (cloudCoveragePct >= 50) return "cloudy";
  return "ready";
}
