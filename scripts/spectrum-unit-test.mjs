import test from "node:test";
import assert from "node:assert/strict";
import {
  SPECTRUM_PRESETS,
  applySpectrumPreset,
  createSpectrumLoader,
  drawSpectrum,
  isSpectrumType,
  spectrumFromPayload,
  spectrumLevels,
} from "../frontend/spectrum.js";
import { DEFAULT_STYLE, drawTrack } from "../frontend/visuals.js";

function payload(duration = 1, fill = 0) {
  const values = Buffer.alloc((Math.ceil(duration * 30) + 1) * 64, fill);
  return {
    version: 1,
    fps: 30,
    bands: 64,
    frameCount: values.length / 64,
    duration,
    minHz: 40,
    maxHz: 11025,
    encoding: "u8-base64",
    data: values.toString("base64"),
  };
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
function context() {
  const calls = [];
  const canvas = new Proxy(
    { calls },
    {
      get(target, key) {
        if (key in target) return target[key];
        return (...args) => calls.push([key, ...args]);
      },
      set(target, key, value) {
        target[key] = value;
        return true;
      },
    },
  );
  return canvas;
}
const media = { id: "audio-a", duration: 1, hasAudio: true };

test("payload validation rejects malformed formats and truncated frames", () => {
  const source = payload();
  assert.equal(spectrumFromPayload(source).values.length, 31 * 64);
  for (const change of [
    { version: 2 },
    { fps: 0 },
    { bands: 32 },
    { frameCount: 30 },
    { duration: NaN },
    { data: "AA==" },
    { encoding: "raw" },
  ])
    assert.throws(() => spectrumFromPayload({ ...source, ...change }));
  assert.throws(
    () => spectrumFromPayload({ ...source, duration: 1201, frameCount: 36031 }),
    /格式无效/,
  );
  assert.equal(isSpectrumType("spectrum-bars"), true);
  assert.equal(isSpectrumType("spectrum-ring"), true);
  assert.equal(isSpectrumType("classic"), false);
});

test("seekable interpolation, band max pooling and gain use actual sample values", () => {
  const source = payload();
  const bytes = Buffer.from(source.data, "base64");
  bytes[64 + 7] = 255;
  const data = spectrumFromPayload({
    ...source,
    data: bytes.toString("base64"),
  });
  assert.equal(spectrumLevels(data, 1 / 60, 16, 1)[1], 0.5);
  assert.equal(spectrumLevels(data, 1 / 30, 32, 4)[3], 1);
  assert.deepEqual(spectrumLevels(data, -2), spectrumLevels(data, 0));
  assert.deepEqual(spectrumLevels(data, 10), spectrumLevels(data, 1));
  const first = spectrumLevels(data, 1 / 60);
  spectrumLevels(data, 0.8);
  assert.deepEqual(first, spectrumLevels(data, 1 / 60));
  assert(spectrumLevels(null, 0).every((value) => value === 0));
});

test("silence draws only a baseline; active bars and ring grow inside the canvas", () => {
  const silent = spectrumFromPayload(payload());
  const active = spectrumFromPayload(payload(1, 180));
  for (const trackType of ["spectrum-bars", "spectrum-ring"]) {
    const style = { ...DEFAULT_STYLE, trackType, position: 0.5 };
    const quiet = context();
    drawSpectrum(quiet, 640, 360, 0.5, style, silent);
    assert.equal(
      quiet.calls.filter(([name]) => name === "roundRect" || name === "lineTo")
        .length,
      0,
    );
    const loud = context();
    drawTrack(loud, 640, 360, [], 0.5, style, null, null, active);
    assert.equal(
      loud.calls.filter(
        ([name]) =>
          name === (trackType === "spectrum-bars" ? "roundRect" : "lineTo"),
      ).length,
      32,
    );
    for (const call of loud.calls)
      for (const value of call.slice(1))
        if (typeof value === "number") assert(Number.isFinite(value));
    if (trackType === "spectrum-bars")
      for (const [, x, y, width, height] of loud.calls.filter(
        ([name]) => name === "roundRect",
      )) {
        assert(x > 0 && y > 0 && x + width < 640 && y + height < 360);
      }
  }
});

test("successful analysis is reused while changing styles for the same media", async () => {
  const calls = [];
  const loader = createSpectrumLoader({
    request: async (path, body) => {
      calls.push([path, body]);
      return path === "/api/spectrum"
        ? { id: "job-a" }
        : { status: "done", result: payload(1, 100) };
    },
  });
  await loader.load(media);
  assert.equal(loader.getState().status, "ready");
  await loader.load(media);
  assert.equal(calls.length, 2);
  assert(loader.getState().spectrum.values.some((value) => value > 0));
});

test("superseded POST response is cancelled and cannot replace new media data", async () => {
  const old = deferred(),
    calls = [];
  const loader = createSpectrumLoader({
    request: async (path, body) => {
      calls.push([path, body]);
      if (path === "/api/spectrum")
        return body.mediaId === "audio-a" ? old.promise : { id: "job-b" };
      if (path.endsWith("/cancel")) return {};
      return { status: "done", result: payload(1, 200) };
    },
  });
  const first = loader.load(media);
  await loader.load({ ...media, id: "audio-b" });
  const newest = loader.getState().spectrum;
  old.resolve({ id: "job-a" });
  await first;
  await Promise.resolve();
  assert.equal(loader.getState().spectrum, newest);
  assert(calls.some(([path]) => path === "/api/jobs/job-a/cancel"));
});

test("old polling response and errors are ignored after changing media", async () => {
  const old = deferred();
  const loader = createSpectrumLoader({
    request: async (path, body) => {
      if (path === "/api/spectrum") return { id: body.mediaId };
      if (path.endsWith("/cancel")) return {};
      return path.endsWith("audio-a")
        ? old.promise
        : { status: "done", result: payload(1, 20) };
    },
  });
  const first = loader.load(media);
  await Promise.resolve();
  await loader.load({ ...media, id: "audio-b" });
  old.reject(Error("old request failed"));
  await first;
  assert.equal(loader.getState().status, "ready");
  assert.equal(loader.getState().spectrum.values[0], 20);
});

test("network error can be retried and malformed payload never becomes ready", async () => {
  let attempt = 0;
  const loader = createSpectrumLoader({
    request: async (path) => {
      if (path === "/api/spectrum") {
        if (++attempt === 1) throw Error("offline");
        return { id: "retry" };
      }
      return { status: "done", result: payload() };
    },
  });
  await loader.load(media);
  assert.equal(loader.getState().status, "error");
  assert.match(loader.getState().message, /offline/);
  await loader.load(media, true);
  assert.equal(loader.getState().status, "ready");
  const broken = createSpectrumLoader({
    request: async (path) =>
      path === "/api/spectrum"
        ? { id: "broken" }
        : { status: "done", result: {} },
  });
  await broken.load(media);
  assert.equal(broken.getState().status, "error");
  assert.equal(broken.getState().spectrum, null);
});

test("no audio never reserves a task; cancel clears scheduled polling and current data", async () => {
  const calls = [],
    timers = new Map();
  const loader = createSpectrumLoader({
    request: async (path) => {
      calls.push(path);
      return path === "/api/spectrum"
        ? { id: "loading" }
        : { status: "running", progress: 40 };
    },
    schedule: (fn) => {
      timers.set(1, fn);
      return 1;
    },
    unschedule: (id) => timers.delete(id),
  });
  await loader.load({ ...media, hasAudio: false });
  assert.equal(loader.getState().status, "unsupported");
  assert.equal(calls.length, 0);
  loader.setMedia({ ...media, id: "audio-c" });
  await loader.load();
  assert.equal(timers.size, 1);
  loader.cancel(true);
  await Promise.resolve();
  assert.equal(loader.getState().status, "error");
  assert.equal(loader.getState().spectrum, null);
  assert.equal(timers.size, 0);
  assert(calls.includes("/api/jobs/loading/cancel"));
  loader.setMedia(null);
  assert.equal(loader.getState().status, "idle");
});

function paintedContext() {
  const target = context();
  for (const name of ["createLinearGradient", "createRadialGradient"]) {
    target[name] = (...args) => {
      target.calls.push([name, ...args]);
      return {
        addColorStop: (...stop) => target.calls.push(["colorStop", ...stop]),
      };
    };
  }
  return target;
}

test("beauty presets preserve media-related geometry and never mutate the source style", () => {
  const original = {
    ...DEFAULT_STYLE,
    trackType: "spectrum-ring",
    spectrumBands: 64,
    spectrumGain: 2.25,
    spectrumScale: 0.7,
    position: 0.42,
    spectrumRotation: 35,
  };
  const snapshot = { ...original };
  assert.equal(SPECTRUM_PRESETS.length, 4);
  for (const preset of SPECTRUM_PRESETS) {
    const selected = applySpectrumPreset(original, preset.id);
    for (const key of [
      "trackType",
      "spectrumBands",
      "spectrumGain",
      "spectrumScale",
      "position",
      "spectrumRotation",
    ])
      assert.equal(selected[key], original[key]);
    assert.deepEqual(original, snapshot);
    assert(Object.isFrozen(preset.style));
    assert.notEqual(selected, original);
  }
  assert.deepEqual(applySpectrumPreset(original, "missing"), original);
});

test("gradients, gap, square caps and disabled baseline affect the actual draw commands", () => {
  const active = spectrumFromPayload(payload(1, 255));
  for (const trackType of ["spectrum-bars", "spectrum-ring"]) {
    const style = {
      ...DEFAULT_STYLE,
      trackType,
      position: 0.5,
      spectrumFill: "gradient",
      spectrumBaseline: false,
      spectrumGap: 0.6,
      spectrumCap: "square",
    };
    const canvas = paintedContext();
    drawSpectrum(canvas, 640, 360, 0.5, style, active);
    assert.equal(
      canvas.calls.filter(
        ([name]) =>
          name ===
          (trackType === "spectrum-ring"
            ? "createRadialGradient"
            : "createLinearGradient"),
      ).length,
      1,
    );
    const stops = canvas.calls.filter(([name]) => name === "colorStop");
    assert(stops.some(([, , color]) => color === style.secondaryColor));
    assert(stops.some(([, , color]) => color === style.color));
    assert.equal(
      canvas.calls.filter(([name]) => name === "arc" || name === "fillRect")
        .length,
      0,
    );
    if (trackType === "spectrum-bars") {
      const rectangles = canvas.calls.filter(([name]) => name === "roundRect");
      assert.equal(rectangles.length, 32);
      assert(rectangles.every((call) => call[5] === 0));
      assert(
        Math.abs(rectangles[0][3] - ((640 * style.barWidth) / 32) * 0.4) < 0.01,
      );
    } else assert.equal(canvas.lineCap, "butt");
  }
});

test("legacy projects without beauty fields retain the same default drawing", () => {
  const active = spectrumFromPayload(payload(1, 150));
  for (const trackType of ["spectrum-bars", "spectrum-ring"]) {
    const full = { ...DEFAULT_STYLE, trackType, position: 0.5 };
    const legacy = { ...full };
    for (const key of [
      "spectrumFill",
      "spectrumGlow",
      "spectrumGap",
      "spectrumCap",
      "spectrumBaseline",
      "spectrumRotation",
    ])
      delete legacy[key];
    const first = context(),
      second = context();
    drawSpectrum(first, 640, 360, 0.5, full, active);
    drawSpectrum(second, 640, 360, 0.5, legacy, active);
    assert.deepEqual(first.calls, second.calls);
  }
});

test("ring rotation changes the low-frequency direction", () => {
  const source = payload();
  const bytes = Buffer.from(source.data, "base64");
  for (let frame = 0; frame < 31; frame++) bytes[frame * 64] = 255;
  const data = spectrumFromPayload({
    ...source,
    data: bytes.toString("base64"),
  });
  const style = {
    ...DEFAULT_STYLE,
    trackType: "spectrum-ring",
    position: 0.5,
    spectrumBaseline: false,
    spectrumRotation: 90,
  };
  const canvas = context();
  drawSpectrum(canvas, 640, 360, 0.5, style, data);
  const tip = canvas.calls.find(([name]) => name === "lineTo");
  assert(tip[1] > 400);
  assert(Math.abs(tip[2] - 180) < 0.01);
});

test("glow reuses its offscreen surface and silence does not draw a glow layer", (t) => {
  const previous = globalThis.OffscreenCanvas;
  const surfaces = [];
  globalThis.OffscreenCanvas = class {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.context = paintedContext();
      surfaces.push(this);
    }
    getContext() {
      return this.context;
    }
  };
  t.after(() => {
    if (previous === undefined) delete globalThis.OffscreenCanvas;
    else globalThis.OffscreenCanvas = previous;
  });
  const active = spectrumFromPayload(payload(1, 180));
  const style = {
    ...DEFAULT_STYLE,
    trackType: "spectrum-bars",
    position: 0.5,
    spectrumGlow: 0.75,
    spectrumFill: "gradient",
    spectrumBaseline: false,
  };
  const canvas = paintedContext();
  drawSpectrum(canvas, 640, 360, 0.5, style, active);
  drawSpectrum(canvas, 320, 180, 0.5, style, active);
  assert.equal(surfaces.length, 1);
  assert.equal(surfaces[0].width, 320);
  assert.equal(surfaces[0].height, 180);
  assert.equal(canvas.calls.filter(([name]) => name === "drawImage").length, 4);
  const silent = paintedContext();
  drawSpectrum(silent, 640, 360, 0.5, style, spectrumFromPayload(payload()));
  assert.equal(
    silent.calls.filter(
      ([name]) =>
        name === "drawImage" ||
        name === "fillRect" ||
        name === "arc" ||
        name === "roundRect",
    ).length,
    0,
  );
});
