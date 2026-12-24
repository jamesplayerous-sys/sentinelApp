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

interface RetainedAssetCandidate {
  captureId: string;
  capturedAt: string;
  status: CaptureStatus;
  rgbUrl: string | null;
  thumbnailUrl: string | null;
}

interface LatestUpdateResult {
  status: CaptureResultStatus;
  stationId: string;
  captureId: string;
  coverage: SatelliteCoverage;
}

const LATEST_HISTORY_LIMIT = 5;
export const CLOUDY_STATUS_THRESHOLD_PCT = 50;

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
    const attempts = await this.db
      .collection("satellite_attempts")
      .where("sceneId", "==", sceneId)
      .get();
    const latestAttempt = attempts.docs
      .filter((document) => document.get("stationId") === stationId)
      .sort(
        (a, b) =>
          Date.parse(String(b.get("attemptedAt"))) -
          Date.parse(String(a.get("attemptedAt"))),
      )[0];
    if (latestAttempt?.get("status") === "error") return false;

    return existing.docs.some((document) => {
      if (document.get("stationId") !== stationId || document.get("status") === "error") {
        return false;
      }
      const assets = document.get("assets") as
        | { rgbUrl?: unknown; thumbnailUrl?: unknown }
        | undefined;
      // Older records without published images must be eligible for a retry/backfill.
      return (
        document.get("imageValidated") === true &&
        typeof assets?.rgbUrl === "string" &&
        typeof assets.thumbnailUrl === "string" &&
        isValidAssetUrl(assets.rgbUrl) &&
        isValidAssetUrl(assets.thumbnailUrl)
      );
    });
  }

  async unverifiedRetainedSceneIds(stationId: string): Promise<Set<string>> {
    const snapshot = await this.db.collection("satellite_latest").doc(stationId).get();
    const latest = snapshot.data() as SatelliteLatest | undefined;
    if (!latest) return new Set();
    const captureIds = new Set([
      latest.captureId,
      ...(latest.history ?? []).map((entry) => entry.captureId),
    ]);
    const sceneIds = new Set<string>();
    for (const captureId of captureIds) {
      if (!captureId) continue;
      const capture = await this.db.collection("satellite_coverage").doc(captureId).get();
      const coverage = capture.data() as SatelliteCoverage | undefined;
      if (coverage?.imageValidated === true) continue;
      if (!coverage || coverage.stationId !== stationId || typeof coverage.sceneId !== "string") {
        console.warn(`[${stationId}] Cannot repair retained capture ${captureId}: missing or inconsistent metadata.`);
        continue;
      }
      sceneIds.add(coverage.sceneId);
    }
    return sceneIds;
  }

  async recordCapture(captureId: string, coverage: SatelliteCoverage): Promise<void> {
    await this.db.collection("satellite_coverage").doc(captureId).set(coverage);
  }

  async restoreValidatedLatest(stationId: string, sceneId: string, captureId: string): Promise<void> {
    const snapshot = await this.db.collection("satellite_coverage").doc(captureId).get();
    const coverage = snapshot.data() as SatelliteCoverage | undefined;
    if (
      !coverage ||
      coverage.stationId !== stationId ||
      coverage.sceneId !== sceneId ||
      coverage.imageValidated !== true
    ) {
      throw new Error(`Validated capture ${captureId} is missing or inconsistent.`);
    }
    const snapshotLatest = await this.db.collection("satellite_latest").doc(stationId).get();
    const latest = snapshotLatest.data() as SatelliteLatest | undefined;
    if (
      latest?.captureId === captureId &&
      latest.capturedAt === coverage.capturedAt &&
      latest.status === coverage.status &&
      latest.snowCoveragePct === coverage.metrics.snowCoveragePct &&
      latest.cloudCoveragePct === coverage.metrics.cloudCoveragePct &&
      latest.confidence === coverage.metrics.confidence &&
      latest.previewUrl === coverage.assets.thumbnailUrl
    ) return;
    if (!await this.updateLatest({ status: "ok", stationId, captureId, coverage })) {
      throw new Error(`Validated capture ${captureId} cannot be restored as latest.`);
    }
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

  async retainedAssetCaptureIds(
    stationId: string,
    additions: readonly RetainedAssetCandidate[],
  ): Promise<Set<string>> {
    const snapshot = await this.db.collection("satellite_latest").doc(stationId).get();
    const latest = snapshot.data() as SatelliteLatest | undefined;
    const candidates = new Map<string, CaptureReference>();
    const include = (
      captureId: unknown,
      capturedAt: unknown,
      status: unknown,
      previewUrl: unknown,
      rgbUrl?: unknown,
      thumbnailUrl?: unknown,
    ): void => {
      if (
        typeof captureId !== "string" ||
        typeof capturedAt !== "string" ||
        !isSuccessfulCoverageStatus(status) ||
        !isValidAssetUrl(previewUrl) ||
        (rgbUrl !== undefined && !isValidAssetUrl(rgbUrl)) ||
        (thumbnailUrl !== undefined && !isValidAssetUrl(thumbnailUrl))
      ) {
        return;
      }
      candidates.set(captureId, { captureId, capturedAt });
    };

    if (latest) {
      include(
        latest.captureId,
        latest.capturedAt,
        latest.status,
        latest.previewUrl,
      );
      for (const entry of latest.history ?? []) {
        include(entry.captureId, entry.capturedAt, entry.status, entry.previewUrl);
      }
    }
    for (const addition of additions) {
      include(
        addition.captureId,
        addition.capturedAt,
        addition.status,
        addition.thumbnailUrl,
        addition.rgbUrl,
        addition.thumbnailUrl,
      );
    }

    return new Set(
      [...candidates.values()]
        .sort(compareCaptures)
        .slice(0, LATEST_HISTORY_LIMIT)
        .map((capture) => capture.captureId),
    );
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
      .sort(compareCaptures)
      .slice(0, LATEST_HISTORY_LIMIT);

    let keepCurrent = false;
    if (current && current.captureId !== captureId && Date.parse(current.capturedAt) >= Date.parse(coverage.capturedAt)) {
      const currentCoverage = await this.db.collection("satellite_coverage").doc(current.captureId).get();
      keepCurrent = currentCoverage.get("imageValidated") === true;
    }
    if (keepCurrent && current) {
      await ref.set({ ...current, history });
      return true;
    }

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

}

function isValidAssetUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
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

function isSuccessfulCoverageStatus(value: unknown): value is Exclude<CaptureStatus, "error"> {
  return value === "ready" || value === "cloudy" || value === "no_data";
}

function compareCaptures(a: CaptureReference, b: CaptureReference): number {
  return Date.parse(b.capturedAt) - Date.parse(a.capturedAt) || a.captureId.localeCompare(b.captureId);
}

export function statusForMetrics(
  cloudCoveragePct: number,
  validPixelsPct: number,
): CaptureStatus {
  if (validPixelsPct < 1) return "no_data";
  if (cloudCoveragePct >= CLOUDY_STATUS_THRESHOLD_PCT) return "cloudy";
  return "ready";
}
