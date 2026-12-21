import "dotenv/config";
import { createHash } from "node:crypto";
import {
  RESOLUTION_METERS,
  RETENTION_CAPTURES,
  SEARCH_WINDOW_DAYS,
  STATIONS,
} from "./config/stations.js";
import { CdseClient, metricsWithConfidence } from "./services/cdse.js";
import { FirebaseStore, statusForMetrics } from "./services/firebase.js";
import type { SatelliteCoverage } from "./types.js";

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
    requiredEnv("FIREBASE_STORAGE_BUCKET"),
  );
  const failures: Error[] = [];

  for (const station of STATIONS) {
    let captureRecorded = false;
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

      try {
        const [stats, processed] = await Promise.all([
          cdse.getStatistics(scene, station, RESOLUTION_METERS),
          cdse.processScene(scene, station, RESOLUTION_METERS),
        ]);
        const metrics = metricsWithConfidence(stats, station.ndsiThreshold);
        const assets = await firebase.storeAssets(station.id, captureId, processed);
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
        await firebase.recordCapture(captureId, coverage);
        captureRecorded = true;
        await firebase.updateLatest(station.id, captureId, coverage);
        await firebase.pruneStation(station.id, RETENTION_CAPTURES);
        console.info(`[${station.id}] Stored capture ${captureId} (${coverage.status}).`);
      } catch (error) {
        if (!captureRecorded) {
          const failureRecord = await firebase.recordFailure(
            captureId,
            station,
            scene,
            RESOLUTION_METERS,
            error,
          );
          await firebase.updateLatest(station.id, captureId, failureRecord);
        }
        throw error;
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      failures.push(new Error(`[${station.id}] ${failure.message}`, { cause: failure }));
      console.error(`[${station.id}] Sync failed:`, failure);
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
