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

function pause(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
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

  for (const [stationIndex, station] of STATIONS.entries()) {
    let sceneId: string | null = null;
    try {
      console.info(`[${station.id}] Searching the latest Sentinel-2 L2A scene.`);
      const scene = await cdse.findLatestScene(station, SEARCH_WINDOW_DAYS);
      if (!scene) {
        console.info(`[${station.id}] No eligible scenes in the last ${SEARCH_WINDOW_DAYS} days.`);
        continue;
      }

      sceneId = scene.id;
      const captureId = captureIdFor(station.id, scene.id);
      if (await firebase.hasScene(station.id, scene.id)) {
        console.info(`[${station.id}] Scene ${scene.id} already recorded; skipping.`);
        continue;
      }

      const assets = rawAssetUrls(station.id, captureId);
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
      const failure = error instanceof Error ? error : new Error(String(error));
      failures.push(new Error(`[${station.id}] ${failure.message}`, { cause: failure }));
      console.error(`[${station.id}] Sync failed:`, failure);
      try {
        await firebase.recordAttempt(station.id, "error", sceneId, [failure.message]);
      } catch (attemptError) {
        const recordFailure =
          attemptError instanceof Error ? attemptError : new Error(String(attemptError));
        failures.push(
          new Error(`[${station.id}] Could not record failed attempt: ${recordFailure.message}`, {
            cause: recordFailure,
          }),
        );
      }
    } finally {
      if (stationIndex < STATIONS.length - 1) {
        await pause(1_500);
      }
    }
  }

  if (pendingCaptures.length > 0) {
    try {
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
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      for (const capture of pendingCaptures) {
        await firebase.recordAttempt(
          capture.stationId,
          "error",
          capture.coverage.sceneId,
          [failure.message],
        );
      }
      throw failure;
    }

    for (const capture of pendingCaptures) {
      try {
        await firebase.recordCapture(capture.captureId, capture.coverage);
        const latestUpdated = await firebase.updateLatest({
          status: "ok",
          stationId: capture.stationId,
          captureId: capture.captureId,
          coverage: capture.coverage,
        });
        if (!latestUpdated) {
          throw new Error(
            "Latest capture was not updated because the result or required image URLs were invalid.",
          );
        }
        await firebase.recordAttempt(
          capture.stationId,
          "ok",
          capture.coverage.sceneId,
          [],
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
        await firebase.recordAttempt(
          capture.stationId,
          "error",
          capture.coverage.sceneId,
          [failure.message],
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
