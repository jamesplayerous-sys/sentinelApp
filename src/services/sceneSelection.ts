import type { StationConfig } from "../config/stations.js";
import {
  NoUsableImageError,
  type CdseClient,
  type ProcessedScene,
  type Scene,
  type SceneStats,
} from "./cdse.js";
import type { FirebaseStore } from "./firebase.js";

export interface SelectedScene {
  scene: Scene;
  images: ProcessedScene;
  stats: SceneStats;
}

export type SceneSelection =
  | { kind: "existing"; scene: Scene }
  | { kind: "processed"; result: SelectedScene };

export async function processCandidate(
  client: Pick<CdseClient, "processScene" | "getStatistics">,
  station: StationConfig,
  scene: Scene,
  resolutionMeters: number,
  pause: (milliseconds: number) => Promise<void>,
): Promise<SelectedScene> {
  const images = await client.processScene(scene, station, resolutionMeters);
  await pause(1_000);
  const stats = await client.getStatistics(scene, station, resolutionMeters);
  return { scene, images, stats };
}

export async function selectScene(
  client: Pick<CdseClient, "processScene" | "getStatistics">,
  store: Pick<FirebaseStore, "hasScene">,
  station: StationConfig,
  scenes: readonly Scene[],
  resolutionMeters: number,
  pause: (milliseconds: number) => Promise<void>,
): Promise<SceneSelection | null> {
  const rejected: NoUsableImageError[] = [];
  for (const scene of scenes) {
    if (await store.hasScene(station.id, scene.id)) {
      console.info(`[${station.id}] Scene ${scene.id} already recorded and validated; skipping.`);
      return { kind: "existing", scene };
    }
    try {
      return { kind: "processed", result: await processCandidate(client, station, scene, resolutionMeters, pause) };
    } catch (error) {
      if (!(error instanceof NoUsableImageError)) throw error;
      rejected.push(error);
      console.warn(`[${station.id}] ${error.message} Trying the next scene.`);
    }
  }
  if (rejected.length) {
    throw new AggregateError(rejected, `[${station.id}] No eligible scene produced usable imagery.`);
  }
  return null;
}
