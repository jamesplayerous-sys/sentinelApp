import type { Bbox, StationConfig } from "../config/stations.js";
import type { CoverageMetrics } from "../types.js";

const IDENTITY_URL =
  "https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/token";
const CATALOG_URL = "https://sh.dataspace.copernicus.eu/catalog/v1/search";
const PROCESS_URL = "https://sh.dataspace.copernicus.eu/api/v1/process";
const STATISTICS_URL = "https://sh.dataspace.copernicus.eu/api/v1/statistics";
const COLLECTION = "sentinel-2-l2a";
const CRS84 = "http://www.opengis.net/def/crs/OGC/1.3/CRS84";
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const RETRY_BASE_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 60_000;

export async function fetchWithRetry(
  url: string | URL | Request,
  init?: RequestInit,
  maxRetries = 4,
): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(url, init);
    if (!RETRYABLE_STATUSES.has(response.status) || attempt >= maxRetries) {
      return response;
    }

    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    await response.body?.cancel();
    const exponentialDelay = Math.min(
      MAX_RETRY_DELAY_MS,
      RETRY_BASE_DELAY_MS * 2 ** attempt,
    );
    const delayMs = retryAfterMs ?? Math.random() * exponentialDelay;
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
  }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const seconds = Number(trimmed);
  if (trimmed !== "" && Number.isFinite(seconds)) {
    return Math.max(0, Math.min(MAX_RETRY_DELAY_MS, seconds * 1000));
  }

  const retryAt = Date.parse(trimmed);
  if (Number.isNaN(retryAt)) return undefined;
  return Math.max(0, Math.min(MAX_RETRY_DELAY_MS, retryAt - Date.now()));
}

interface StacItem {
  id: string;
  properties: {
    datetime?: string;
    "eo:cloud_cover"?: number;
    cloudCover?: number;
  };
}

interface StacSearchResponse {
  features?: StacItem[];
  context?: { next?: number };
}

export interface ProcessedScene {
  rgb: Buffer;
  ndsi: Buffer;
  thumbnail: Buffer;
}

export interface Scene {
  id: string;
  capturedAt: string;
  cloudCoverPct: number;
}

export interface SceneStats {
  snowCoveragePct: number;
  cloudCoveragePct: number;
  validPixelsPct: number;
}

export class NoUsableImageError extends Error {}

export class CdseClient {
  private accessToken: string | undefined;
  private tokenExpiresAt = 0;

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
  ) {}

  async findScenes(
    station: StationConfig,
    searchWindowDays: number,
  ): Promise<Scene[]> {
    const now = new Date();
    const from = new Date(now.getTime() - searchWindowDays * 24 * 60 * 60 * 1000);
    const items: StacItem[] = [];
    const seenPages = new Set<number>();
    let next: number | undefined;
    do {
      const response = await this.request<StacSearchResponse>(CATALOG_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          collections: [COLLECTION],
          bbox: station.bbox,
          datetime: `${from.toISOString()}/${now.toISOString()}`,
          limit: 100,
          ...(next === undefined ? {} : { next }),
        }),
      });
      if (!Array.isArray(response.features)) {
        throw new Error("Sentinel Hub Catalog API returned no features array.");
      }
      items.push(...response.features);
      next = response.context?.next;
      if (next !== undefined) {
        if (!Number.isSafeInteger(next) || next < 0 || seenPages.has(next)) {
          throw new Error("Sentinel Hub Catalog API returned an invalid pagination token.");
        }
        seenPages.add(next);
      }
    } while (next !== undefined);

    return items
      .map((item) => ({
        id: item.id,
        capturedAt: item.properties?.datetime,
        cloudCoverPct: item.properties?.["eo:cloud_cover"] ?? item.properties?.cloudCover,
      }))
      .filter(
        (scene): scene is Scene =>
          typeof scene.id === "string" &&
          scene.id.length > 0 &&
          typeof scene.capturedAt === "string" &&
          Number.isFinite(Date.parse(scene.capturedAt)) &&
          typeof scene.cloudCoverPct === "number" &&
          Number.isFinite(scene.cloudCoverPct) &&
          scene.cloudCoverPct <= station.maxCloudSearchPct,
      )
      .sort((a, b) => Date.parse(b.capturedAt) - Date.parse(a.capturedAt));
  }

  async processScene(
    scene: Scene,
    station: StationConfig,
    resolutionMeters: number,
  ): Promise<ProcessedScene> {
    const timeRange = this.sceneTimeRange(scene.capturedAt);
    const rgb = await this.processImage(
      station.bbox,
      resolutionMeters,
      timeRange,
      RGB_EVALSCRIPT,
    );
    const sharpModule = await import("sharp");
    const pixels = await sharpModule.default(rgb).toColourspace("srgb").ensureAlpha().raw().toBuffer();
    let hasVisibleColor = false;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] > 0 && (pixels[i] > 0 || pixels[i + 1] > 0 || pixels[i + 2] > 0)) {
        hasVisibleColor = true;
        break;
      }
    }
    if (!hasVisibleColor) {
      throw new NoUsableImageError(`Scene ${scene.id} produced an RGB image without visible color.`);
    }

    const ndsi = await this.processImage(
      station.bbox,
      resolutionMeters,
      timeRange,
      NDSI_EVALSCRIPT(station.ndsiThreshold),
    );
    const thumbnail = await sharpModule.default(rgb)
      .resize({ width: 640, height: 640, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 82 })
      .toBuffer();

    return { rgb, ndsi, thumbnail };
  }

  async getStatistics(
    scene: Scene,
    station: StationConfig,
    resolutionMeters: number,
  ): Promise<SceneStats> {
    const latitude = (station.bbox[1] + station.bbox[3]) / 2;
    const resx = resolutionMeters / (111_320 * Math.cos((latitude * Math.PI) / 180));
    const resy = resolutionMeters / 110_574;
    const expectedPixelCount = bboxAreaMeters(station.bbox, latitude) / resolutionMeters ** 2;
    const timeRange = this.sceneDayTimeRange(scene.capturedAt);
    const response = await this.request<{
      data?: Array<{
        outputs?: {
          default?: {
            bands?: Record<string, { stats?: { mean?: number; sampleCount?: number; noDataCount?: number } }>;
          };
        };
      }>;
    }>(STATISTICS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        input: this.inputPayload(station.bbox, this.sceneTimeRange(scene.capturedAt)),
        aggregation: {
          timeRange,
          aggregationInterval: { of: "P1D" },
          evalscript: STATISTICS_EVALSCRIPT(station.ndsiThreshold),
          // resx/resy use the input CRS units; CRS84 requires converting meters to degrees.
          resx,
          resy,
        },
        calculations: { default: {} },
      }),
    });

    const bands = response.data?.[0]?.outputs?.default?.bands;
    if (!bands?.B0 || !bands.B1 || !bands.B2) {
      throw new Error(`CDSE Statistical API returned no usable statistics for ${scene.id}.`);
    }

    const sampleCount = bands.B2.stats?.sampleCount;
    const noDataCount = bands.B2.stats?.noDataCount;
    if (
      typeof sampleCount !== "number" ||
      typeof noDataCount !== "number" ||
      ![sampleCount, noDataCount].every(Number.isFinite) ||
      noDataCount < 0 ||
      noDataCount > sampleCount
    ) {
      throw new Error(`CDSE Statistical API returned invalid statistics for ${scene.id}.`);
    }
    if (sampleCount === noDataCount) {
      throw new NoUsableImageError(`Scene ${scene.id} has no valid statistical samples.`);
    }
    const snow = bands.B0.stats?.mean;
    const cloud = bands.B1.stats?.mean;
    if (typeof snow !== "number" || typeof cloud !== "number" || ![snow, cloud].every(Number.isFinite)) {
      throw new Error(`CDSE Statistical API returned invalid statistics for ${scene.id}.`);
    }

    return {
      snowCoveragePct: toPercent(snow),
      cloudCoveragePct: toPercent(cloud),
      validPixelsPct: toPercent((sampleCount - noDataCount) / expectedPixelCount),
    };
  }

  private async processImage(
    bbox: Bbox,
    resolutionMeters: number,
    timeRange: { from: string; to: string },
    evalscript: string,
  ): Promise<Buffer> {
    const latitude = (bbox[1] + bbox[3]) / 2;
    const widthMeters =
      (bbox[2] - bbox[0]) * 111_320 * Math.cos((latitude * Math.PI) / 180);
    const heightMeters = (bbox[3] - bbox[1]) * 110_574;
    const width = Math.max(1, Math.ceil(widthMeters / resolutionMeters));
    const height = Math.max(1, Math.ceil(heightMeters / resolutionMeters));
    const response = await this.request(PROCESS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "image/png" },
      body: JSON.stringify({
        input: this.inputPayload(bbox, timeRange),
        output: {
          width,
          height,
          responses: [{ identifier: "default", format: { type: "image/png" } }],
        },
        evalscript,
      }),
    });

    if (!response.ok) {
      throw await responseError(response);
    }
    const image = Buffer.from(await response.arrayBuffer());
    if (image.length === 0) throw new Error("CDSE returned an empty image.");
    return image;
  }

  private inputPayload(
    bbox: Bbox,
    timeRange: { from: string; to: string },
  ): object {
    return {
      bounds: { bbox, properties: { crs: CRS84 } },
      data: [
        {
          type: COLLECTION,
          dataFilter: {
            timeRange,
            mosaickingOrder: "mostRecent",
            maxCloudCoverage: 100,
          },
        },
      ],
    };
  }

  private sceneTimeRange(capturedAt: string): { from: string; to: string } {
    const center = Date.parse(capturedAt);
    return {
      from: new Date(center - 60_000).toISOString(),
      to: new Date(center + 60_000).toISOString(),
    };
  }

  private sceneDayTimeRange(capturedAt: string): { from: string; to: string } {
    const date = new Date(capturedAt);
    const from = Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate(),
    );
    return {
      from: new Date(from).toISOString(),
      to: new Date(from + 24 * 60 * 60 * 1000).toISOString(),
    };
  }

  private async request<T = Response>(url: string, init: RequestInit): Promise<T> {
    const token = await this.getAccessToken();
    const response = await fetchWithRetry(url, {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${token}` },
    });
    if (!response.ok) throw await responseError(response);
    if (url === PROCESS_URL) return response as T;
    return (await response.json()) as T;
  }

  private async getAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.tokenExpiresAt - 60_000) {
      return this.accessToken;
    }
    const response = await fetch(IDENTITY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.clientId,
        client_secret: this.clientSecret,
      }),
    });
    if (!response.ok) throw await responseError(response);
    const tokenResponse = (await response.json()) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!tokenResponse.access_token) {
      throw new Error("CDSE OAuth response did not contain an access_token.");
    }
    this.accessToken = tokenResponse.access_token;
    this.tokenExpiresAt = Date.now() + (tokenResponse.expires_in ?? 300) * 1000;
    return this.accessToken;
  }
}

async function responseError(response: Response): Promise<Error> {
  const body = await response.text();
  return new Error(
    `CDSE request failed (${response.status} ${response.statusText}): ${body.slice(0, 1000)}`,
  );
}

function toPercent(value: number): number {
  return Math.max(0, Math.min(100, value * 100));
}

function bboxAreaMeters(bbox: Bbox, latitude: number): number {
  const width = (bbox[2] - bbox[0]) * 111_320 * Math.cos((latitude * Math.PI) / 180);
  const height = (bbox[3] - bbox[1]) * 110_574;
  return width * height;
}

export function metricsWithConfidence(
  stats: SceneStats,
  ndsiThreshold: number,
): CoverageMetrics {
  return {
    ...stats,
    ndsiThreshold,
    confidence: Math.round(
      Math.max(0, Math.min(100, stats.validPixelsPct * (1 - stats.cloudCoveragePct / 100))),
    ),
  };
}

const RGB_EVALSCRIPT = `//VERSION=3
function setup() {
  return {
    input: [{ bands: ["B02", "B03", "B04", "dataMask"] }],
    output: { bands: 4, sampleType: "UINT8" }
  };
}
function evaluatePixel(s) {
  if (!s.dataMask) return [0, 0, 0, 0];
  return [2.5 * s.B04 * 255, 2.5 * s.B03 * 255, 2.5 * s.B02 * 255, 255];
}`;

const NDSI_EVALSCRIPT = (threshold: number): string => `//VERSION=3
function setup() {
  return {
    input: [{ bands: ["B03", "B11", "SCL", "dataMask"] }],
    output: { bands: 4, sampleType: "UINT8" }
  };
}
function evaluatePixel(s) {
  const cloud = s.SCL === 3 || s.SCL === 8 || s.SCL === 9 || s.SCL === 10;
  if (!s.dataMask || cloud) return [0, 0, 0, 0];
  const denominator = s.B03 + s.B11;
  const ndsi = denominator === 0 ? -1 : (s.B03 - s.B11) / denominator;
  if (ndsi < ${threshold}) return [0, 0, 0, 0];
  return [40, 180, 255, Math.min(230, Math.round(100 + ndsi * 130))];
}`;

const STATISTICS_EVALSCRIPT = (threshold: number): string => `//VERSION=3
function setup() {
  return {
    input: [{ bands: ["B03", "B11", "SCL", "dataMask"] }],
    output: [
      { id: "default", bands: 3, sampleType: "FLOAT32" },
      { id: "dataMask", bands: 1 }
    ]
  };
}
function evaluatePixel(s) {
  const valid = s.dataMask ? 1 : 0;
  const cloud = s.SCL === 3 || s.SCL === 8 || s.SCL === 9 || s.SCL === 10;
  const denominator = s.B03 + s.B11;
  const ndsi = denominator === 0 ? -1 : (s.B03 - s.B11) / denominator;
  const snow = valid && !cloud && ndsi >= ${threshold} ? 1 : 0;
  return {
    default: [snow, valid && cloud ? 1 : 0, valid],
    dataMask: [valid]
  };
}`;
