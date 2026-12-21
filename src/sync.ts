import "dotenv/config";
import { createHash } from "node:crypto";
import {
  RESOLUTION_METERS,
  RETENTION_CAPTURES,
  SEARCH_WINDOW_DAYS,
  STATIONS,
} from "./config/stations.js";
import {
  publishAssetsBranch,
  rawAssetUrls,
  type AssetCapture,
} from "./services/assetsBranch.js";
import { CdseClient, metricsWithConfidence } from "./services/cdse.js";
import { FirebaseStore, statusForMetrics } from "./services/firebase.js";
import type { SatelliteCoverage } from "./types.js";

interface PendingCapture extends AssetCapture {
  coverage: SatelliteCoverage;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function captureIdFor(stationId: string, sceneId: string): string {
  return createHash("sha256").update(`${stationId}:${sceneId}`).digest("hex");
}

async function main(): Promise<void> {
  const cdse = new CdseClient(
    requiredEnv("CDSE_CLIENT_ID"),
    requiredEnv("CDSE_CLIENT_SECRET"),
  );
  const firebase = new FirebaseStore(
    requiredEnv("FIREBASE_SERVICE_ACCOUNT_JSON"),
  );
  const failures: Error[] = [];
  const pendingCaptures: PendingCapture[] = [];

  for (const station of STATIONS) {
    try {
      console.info(`[${station.id}] Searching the latest Sentinel-2 L2A scene.`);
      const scene = await cdse.findLatestScene(station, SEARCH_WINDOW_DAYS);
      if (!scene) {
        console.info(`[${station.id}] No eligible scenes in the last ${SEARCH_WINDOW_DAYS} days.`);
        continue;
      }

      const captureId = captureIdFor(station.id, scene.id);
      if (await firebase.hasScene(station.id, scene.id)) {
        console.info(`[${station.id}] Scene ${scene.id} already recorded; skipping.`);
        continue;
      }

      const assets = rawAssetUrls(station.id, captureId);
      try {
        const [stats, images] = await Promise.all([
          cdse.getStatistics(scene, station, RESOLUTION_METERS),
          cdse.processScene(scene, station, RESOLUTION_METERS),
        ]);
        const metrics = metricsWithConfidence(stats, station.ndsiThreshold);
        const coverage: SatelliteCoverage = {
          stationId: station.id,
          provider: "cdse-sentinel-2",
          collection: "sentinel-2-l2a",
          sceneId: scene.id,
          capturedAt: scene.capturedAt,
          processedAt: new Date().toISOString(),
          bbox: station.bbox,
          resolutionMeters: RESOLUTION_METERS,
          metrics,
          assets,
          status: statusForMetrics(metrics.cloudCoveragePct, metrics.validPixelsPct),
          notes: [],
        };
        pendingCaptures.push({
          stationId: station.id,
          captureId,
          images,
          coverage,
        });
      } catch (error) {
        const failureRecord = await firebase.recordFailure(
          captureId,
          station,
          scene,
          RESOLUTION_METERS,
          error,
        );
        await firebase.updateLatest(station.id, captureId, failureRecord);
        throw error;
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      failures.push(new Error(`[${station.id}] ${failure.message}`, { cause: failure }));
      console.error(`[${station.id}] Sync failed:`, failure);
    }
  }

  if (pendingCaptures.length > 0) {
    const retainedCaptureIds = new Map<string, ReadonlySet<string>>();
    for (const station of STATIONS) {
      const additions = pendingCaptures
        .filter((capture) => capture.stationId === station.id)
        .map((capture) => ({
          captureId: capture.captureId,
          capturedAt: capture.coverage.capturedAt,
        }));
      retainedCaptureIds.set(
        station.id,
        await firebase.retainedCaptureIds(station.id, additions, RETENTION_CAPTURES),
      );
    }

    await publishAssetsBranch(pendingCaptures, retainedCaptureIds);
    for (const capture of pendingCaptures) {
      try {
        await firebase.recordCapture(capture.captureId, capture.coverage);
        await firebase.updateLatest(
          capture.stationId,
          capture.captureId,
          capture.coverage,
        );
        console.info(
          `[${capture.stationId}] Stored capture ${capture.captureId} (${capture.coverage.status}).`,
        );
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        failures.push(
          new Error(`[${capture.stationId}] Could not save Firestore metadata: ${failure.message}`, {
            cause: failure,
          }),
        );
      }
    }

    for (const station of STATIONS) {
      try {
        await firebase.pruneStation(station.id, RETENTION_CAPTURES);
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        failures.push(
          new Error(`[${station.id}] Could not apply Firestore retention: ${failure.message}`, {
            cause: failure,
          }),
        );
      }
    }
  }

  if (failures.length > 0) {
    throw new AggregateError(failures, `${failures.length} station(s) failed to synchronize.`);
  }
}

main().catch((error: unknown) => {
  console.error("Satellite synchronization failed:", error);
  process.exitCode = 1;
});
