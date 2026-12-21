export type Bbox = [minLng: number, minLat: number, maxLng: number, maxLat: number];

export interface StationConfig {
  id: string;
  name: string;
  bbox: Bbox;
  ndsiThreshold: number;
  maxCloudSearchPct: number;
}

const stations: StationConfig[] = [
  {
    id: "san-isidro",
    name: "San Isidro",
    bbox: [-5.39, 43.02, -5.32, 43.08],
    ndsiThreshold: 0.42,
    maxCloudSearchPct: 85,
  },
  {
    id: "fuentes-de-invierno",
    name: "Fuentes de Invierno",
    bbox: [-5.40, 43.04, -5.33, 43.10],
    ndsiThreshold: 0.42,
    maxCloudSearchPct: 85,
  },
  {
    id: "valgrande-pajares",
    name: "Valgrande-Pajares",
    bbox: [-5.82, 42.96, -5.72, 43.03],
    ndsiThreshold: 0.42,
    maxCloudSearchPct: 85,
  },
];

function parseBboxOverrides(value: string | undefined): Record<string, Bbox> {
  if (!value) return {};

  const parsed: unknown = JSON.parse(value);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("STATION_BBOXES_JSON must be an object keyed by station ID.");
  }

  const overrides: Record<string, Bbox> = {};
  for (const [stationId, candidate] of Object.entries(parsed)) {
    if (
      !Array.isArray(candidate) ||
      candidate.length !== 4 ||
      !candidate.every((coordinate) => typeof coordinate === "number" && Number.isFinite(coordinate)) ||
      candidate[0] >= candidate[2] ||
      candidate[1] >= candidate[3] ||
      candidate[0] < -180 ||
      candidate[2] > 180 ||
      candidate[1] < -90 ||
      candidate[3] > 90
    ) {
      throw new Error(`Invalid bbox override for station "${stationId}".`);
    }
    overrides[stationId] = candidate as Bbox;
  }
  return overrides;
}

const bboxOverrides = parseBboxOverrides(process.env.STATION_BBOXES_JSON);

export const STATIONS: StationConfig[] = stations.map((station) => ({
  ...station,
  bbox: bboxOverrides[station.id] ?? station.bbox,
}));

export const SEARCH_WINDOW_DAYS = Number(process.env.SEARCH_WINDOW_DAYS ?? 14);
export const RESOLUTION_METERS = Number(process.env.RESOLUTION_METERS ?? 20);
export const RETENTION_CAPTURES = Number(process.env.RETENTION_CAPTURES ?? 30);

for (const [name, value] of Object.entries({
  SEARCH_WINDOW_DAYS,
  RESOLUTION_METERS,
  RETENTION_CAPTURES,
})) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number.`);
  }
}
