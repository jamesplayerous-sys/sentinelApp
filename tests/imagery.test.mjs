import assert from "node:assert/strict";
import { mock, test } from "node:test";
import sharp from "sharp";
import { CdseClient, NoUsableImageError } from "../src/services/cdse.ts";
import { FirebaseStore } from "../src/services/firebase.ts";
import { selectScene } from "../src/services/sceneSelection.ts";

const station = {
  id: "station",
  name: "Station",
  bbox: [-5.39, 43.02, -5.32, 43.08],
  ndsiThreshold: 0.42,
  maxCloudSearchPct: 85,
};
const scene = (id, capturedAt = "2026-12-23T11:19:04Z") => ({
  id,
  capturedAt,
  cloudCoverPct: 10,
});
const pause = async () => {};
const json = (value) => new Response(JSON.stringify(value), {
  headers: { "content-type": "application/json" },
});
const token = () => json({ access_token: "test", expires_in: 3600 });

test("catalog pagination uses Sentinel Hub acquisition timestamps and sorts eligible scenes", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).includes("openid-connect")) return token();
    requests.push({ url: String(url), body: JSON.parse(init.body) });
    if (requests.length === 1) {
      return json({
        features: [
          { id: "old", properties: { datetime: "2026-12-20T11:19:04Z", "eo:cloud_cover": 20 } },
          { id: "cloudy", properties: { datetime: "2026-12-24T11:19:04Z", "eo:cloud_cover": 90 } },
        ],
        context: { next: 2 },
      });
    }
    return json({
      features: [{ id: "new", properties: { datetime: "2026-12-23T11:19:04Z", "eo:cloud_cover": 10 } }],
    });
  });
  const results = await new CdseClient("client", "secret").findScenes(station, 14);
  assert.deepEqual(results.map((item) => item.id), ["new", "old"]);
  assert.match(requests[0].url, /sh\.dataspace\.copernicus\.eu\/catalog\/v1\/search$/);
  assert.equal(requests[1].body.next, 2);
  assert.equal(results[0].capturedAt, "2026-12-23T11:19:04Z");
});

test("catalog rejects repeated pagination tokens instead of looping", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("openid-connect")) return token();
    return json({ features: [], context: { next: 1 } });
  });
  await assert.rejects(new CdseClient("client", "secret").findScenes(station, 14), /pagination token/);
});

test("transparent or black RGB is rejected, but a transparent NDSI overlay is allowed", async (t) => {
  const transparent = await sharp({ create: { width: 2, height: 2, channels: 4, background: "#00000000" } }).png().toBuffer();
  const black = await sharp({ create: { width: 2, height: 2, channels: 4, background: "#000000" } }).png().toBuffer();
  const visible = await sharp({ create: { width: 2, height: 2, channels: 4, background: "#765432" } }).png().toBuffer();
  let responseImages = [transparent, black, visible, transparent];
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).includes("openid-connect")) return token();
    requests.push(JSON.parse(init.body));
    return new Response(responseImages.shift(), { headers: { "content-type": "image/png" } });
  });
  const client = new CdseClient("client", "secret");
  await assert.rejects(client.processScene(scene("transparent"), station, 20), NoUsableImageError);
  await assert.rejects(client.processScene(scene("black"), station, 20), NoUsableImageError);
  const images = await client.processScene(scene("visible"), station, 20);
  assert.deepEqual(images.ndsi, transparent);
  assert.equal((await sharp(images.thumbnail).metadata()).format, "jpeg");
  assert.deepEqual(requests[2].input.data[0].dataFilter.timeRange, {
    from: "2026-12-23T11:18:04.000Z",
    to: "2026-12-23T11:20:04.000Z",
  });
});

test("candidate selection retries no-data scenes, stops at a validated scene and propagates other failures", async () => {
  const calls = [];
  const client = {
    async processScene(item) {
      calls.push(item.id);
      if (item.id === "empty") throw new NoUsableImageError("empty");
      if (item.id === "failed") throw new Error("service unavailable");
      return { rgb: Buffer.from("rgb"), ndsi: Buffer.from("ndsi"), thumbnail: Buffer.from("thumb") };
    },
    async getStatistics() {
      return { snowCoveragePct: 1, cloudCoveragePct: 2, validPixelsPct: 90 };
    },
  };
  const store = { async hasScene(_stationId, id) { return id === "recorded"; } };
  const result = await selectScene(client, store, station, [scene("empty"), scene("good")], 20, pause);
  assert.equal(result.kind, "processed");
  assert.equal(result.result.scene.id, "good");
  assert.deepEqual(calls, ["empty", "good"]);
  const existing = await selectScene(client, store, station, [scene("empty"), scene("recorded")], 20, pause);
  assert.equal(existing.kind, "existing");
  assert.equal(existing.scene.id, "recorded");
  await assert.rejects(selectScene(client, store, station, [scene("empty")], 20, pause), AggregateError);
  await assert.rejects(selectScene(client, store, station, [scene("failed"), scene("good")], 20, pause), /service unavailable/);
});

test("statistics exclude no-data samples", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("openid-connect")) return token();
    return json({ data: [{ outputs: { default: { bands: {
      B0: { stats: { mean: 0.5 } },
      B1: { stats: { mean: 0.2 } },
      B2: { stats: { sampleCount: 100, noDataCount: 75 } },
    } } } }] });
  });
  const stats = await new CdseClient("client", "secret").getStatistics(scene("stats"), station, 20);
  const latitude = (station.bbox[1] + station.bbox[3]) / 2;
  const area = (station.bbox[2] - station.bbox[0]) * 111_320 * Math.cos(latitude * Math.PI / 180)
    * (station.bbox[3] - station.bbox[1]) * 110_574;
  assert.ok(Math.abs(stats.validPixelsPct - (25 * 400 / area * 100)) < 1e-10);
});

test("statistics with no valid samples reject the scene", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("openid-connect")) return token();
    return json({ data: [{ outputs: { default: { bands: {
      B0: { stats: {} },
      B1: { stats: {} },
      B2: { stats: { sampleCount: 100, noDataCount: 100 } },
    } } } }] });
  });
  await assert.rejects(new CdseClient("client", "secret").getStatistics(scene("empty"), station, 20), NoUsableImageError);
});

function fakeStore(initial) {
  const data = structuredClone(initial);
  const store = Object.create(FirebaseStore.prototype);
  store.db = {
    collection(name) {
      return {
        doc(id) {
          return {
            async get() {
              const value = data[name]?.[id];
              return { data: () => value, get: (field) => value?.[field] };
            },
            async set(value) {
              data[name] ??= {};
              data[name][id] = value;
            },
          };
        },
        where(field, _op, value) {
          return {
            async get() {
              const docs = Object.values(data[name] ?? {})
                .filter((entry) => entry[field] === value)
                .map((entry) => ({ get: (key) => entry[key] }));
              return { docs };
            },
          };
        },
      };
    },
  };
  return { store, data };
}

test("legacy captures are retried and older repairs do not replace a validated latest capture", async () => {
  const url = "https://raw.githubusercontent.com/a/b/assets/satellite/station/id/rgb.png";
  const current = {
    captureId: "new",
    capturedAt: "2026-12-23T11:19:04Z",
    status: "ready",
    snowCoveragePct: 5,
    cloudCoveragePct: 10,
    confidence: 90,
    previewUrl: url,
    history: [
      { captureId: "new", capturedAt: "2026-12-23T11:19:04Z" },
      { captureId: "old", capturedAt: "2026-12-20T11:19:04Z" },
    ],
  };
  const coverage = (sceneId, imageValidated) => ({
    stationId: "station",
    sceneId,
    status: "ready",
    imageValidated,
    assets: { rgbUrl: url, thumbnailUrl: url },
  });
  const { store, data } = fakeStore({
    satellite_coverage: { new: coverage("new-scene", true), old: coverage("old-scene", undefined) },
    satellite_latest: { station: current },
  });
  assert.equal(await store.hasScene("station", "old-scene"), false);
  assert.equal(await store.hasScene("station", "new-scene"), true);
  assert.deepEqual([...await store.unverifiedRetainedSceneIds("station")], ["old-scene"]);
  const repaired = {
    ...coverage("old-scene", true),
    capturedAt: "2026-12-20T11:19:04Z",
    metrics: { snowCoveragePct: 8, cloudCoveragePct: 9, confidence: 80 },
  };
  data.satellite_coverage.old = repaired;
  await store.restoreValidatedLatest("station", "old-scene", "old");
  assert.equal(data.satellite_latest.station.captureId, "new");
  assert.deepEqual(data.satellite_latest.station.history.map((item) => item.captureId), ["new", "old"]);

  data.satellite_coverage.new.imageValidated = undefined;
  await store.restoreValidatedLatest("station", "old-scene", "old");
  assert.equal(data.satellite_latest.station.captureId, "old");

  data.satellite_latest.station.previewUrl = "https://example.com/stale.jpg";
  await store.restoreValidatedLatest("station", "old-scene", "old");
  assert.equal(data.satellite_latest.station.previewUrl, url);
});

test.after(() => mock.restoreAll());
