import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import type {
  CaptureStatus,
  CaptureResultStatus,
  SatelliteAttempt,
  SatelliteCoverage,
  SatelliteHistoryEntry,
  SatelliteLatest,
} from "../types.js";

interface CaptureReference {
  captureId: string;
  capturedAt: string;
}

interface LatestUpdateResult {
  status: CaptureResultStatus;
  stationId: string;
  captureId: string;
  coverage: SatelliteCoverage;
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
    return existing.docs.some((document) => {
      if (document.get("stationId") !== stationId || document.get("status") === "error") {
        return false;
      }
      const assets = document.get("assets") as
        | { rgbUrl?: unknown; thumbnailUrl?: unknown }
        | undefined;
      return (
        typeof assets?.rgbUrl === "string" &&
        typeof assets.thumbnailUrl === "string" &&
        isValidAssetUrl(assets.rgbUrl) &&
        isValidAssetUrl(assets.thumbnailUrl)
      );
    });
  }

  async recordCapture(captureId: string, coverage: SatelliteCoverage): Promise<void> {
    await this.db.collection("satellite_coverage").doc(captureId).set(coverage);
  }

  async recordAttempt(
    stationId: string,
    status: CaptureResultStatus,
    sceneId: string | null,
    notes: string[],
  ): Promise<void> {
    const attempt: SatelliteAttempt = {
      stationId,
      status,
      attemptedAt: new Date().toISOString(),
      sceneId,
      notes,
    };
    await this.db.collection("satellite_attempts").add(attempt);
  }

  async updateLatest(result: LatestUpdateResult): Promise<boolean> {
    const { stationId, captureId, coverage } = result;
    if (
      result.status !== "ok" ||
      coverage.status === "error" ||
      !isValidAssetUrl(coverage.assets.rgbUrl) ||
      !isValidAssetUrl(coverage.assets.thumbnailUrl)
    ) {
      return false;
    }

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
    return true;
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

function isValidAssetUrl(value: string | null): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname === "raw.githubusercontent.com" &&
      url.pathname.split("/").filter(Boolean).length >= 7
    );
  } catch {
    return false;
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
