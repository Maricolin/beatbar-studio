import { SPECTRUM_PRESETS } from "../frontend/spectrum.js";
import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";

// Disposable BEATBAR_DATA_DIR and a dedicated Chrome profile are required.
const base = process.env.BEATBAR_URL || "http://127.0.0.1:8000";
const output = "artifacts/spectrum-style-acceptance-20261130";
const fixtures = "artifacts/spectrum-fixtures";
const targets = await (
  await fetch("http://127.0.0.1:" + (process.argv[2] || 62880) + "/json/list")
).json();
const target = targets.find(
  (item) => item.type === "page" && item.url.startsWith(base),
);
assert(target, "Start BeatBar and a dedicated CDP browser first");
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});
let sequence = 0,
  spectrumAction = null,
  heldRequest = null;
const calls = new Map(),
  errors = [],
  results = [],
  requests = [],
  exports = [],
  geometry = [];
ws.onmessage = ({ data }) => {
  const message = JSON.parse(data);
  if (message.id) {
    const request = calls.get(message.id);
    if (!request) return;
    calls.delete(message.id);
    message.error
      ? request.reject(Error(message.error.message))
      : request.resolve(message.result);
  } else if (message.method === "Runtime.exceptionThrown") {
    errors.push(
      message.params.exceptionDetails.exception?.description ||
        message.params.exceptionDetails.text,
    );
  } else if (message.method === "Page.javascriptDialogOpening") {
    cdp("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
  } else if (
    message.method === "Network.requestWillBeSent" &&
    message.params.request.url.includes("/api/")
  ) {
    requests.push({
      url: message.params.request.url,
      method: message.params.request.method,
      body: message.params.request.postData,
    });
  } else if (message.method === "Fetch.requestPaused") {
    const id = message.params.requestId;
    if (spectrumAction === "fail") {
      spectrumAction = null;
      cdp("Fetch.fulfillRequest", {
        requestId: id,
        responseCode: 503,
        responseHeaders: [{ name: "Content-Type", value: "application/json" }],
        body: Buffer.from(
          JSON.stringify({ detail: "spectrum test unavailable" }),
        ).toString("base64"),
      }).catch(() => {});
    } else if (spectrumAction === "hold") {
      heldRequest = id;
      spectrumAction = null;
    } else cdp("Fetch.continueRequest", { requestId: id }).catch(() => {});
  }
};
function cdp(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      calls.delete(id);
      reject(Error("CDP timeout: " + method));
    }, 20000);
    calls.set(id, {
      resolve: (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function run(expression) {
  const value = await cdp("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  });
  if (value.exceptionDetails)
    throw Error(
      value.exceptionDetails.exception?.description ||
        value.exceptionDetails.text,
    );
  return value.result.value;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (
      typeof condition === "function" ? await condition() : await run(condition)
    )
      return;
    await sleep(100);
  }
  throw Error("Timed out: " + condition);
}
const click = (selector) =>
  run("document.querySelector(" + JSON.stringify(selector) + ").click()");
const change = (id, value, event = "change") =>
  run(
    "(()=>{const e=document.getElementById(" +
      JSON.stringify(id) +
      ");e.value=" +
      JSON.stringify(String(value)) +
      ";e.dispatchEvent(new Event(" +
      JSON.stringify(event) +
      ",{bubbles:true}));})()",
  );
async function upload(selector, file) {
  const document = await cdp("DOM.getDocument");
  const input = await cdp("DOM.querySelector", {
    nodeId: document.root.nodeId,
    selector,
  });
  assert(input.nodeId, selector);
  await cdp("DOM.setFileInputFiles", {
    nodeId: input.nodeId,
    files: [path.resolve(file)],
  });
}
function pass(message) {
  results.push(message);
  console.log("PASS " + message);
}
const ready = () =>
  until(
    'document.getElementById("connection")?.textContent.includes("已连接")&&!document.getElementById("newProject").disabled',
  );
const spectrumReady = () =>
  until('document.getElementById("spectrumStatus").dataset.status==="ready"');
async function saved() {
  await click("#saveProject");
  await until(
    'document.getElementById("projectStatus").dataset.state==="saved"',
  );
  const id = await run('localStorage.getItem("beatbar.activeProjectId")');
  return (await fetch(base + "/api/projects/" + id)).json();
}
async function reload() {
  const origin = await run("performance.timeOrigin");
  await cdp("Page.reload", { ignoreCache: true });
  await until(async () => {
    try {
      return await run(
        "performance.timeOrigin!==" +
          origin +
          '&&document.readyState==="complete"',
      );
    } catch {
      return false;
    }
  });
  await ready();
}
async function seek(time) {
  await run(
    "document.getElementById('audio').pause();document.getElementById('audio').currentTime=" +
      time,
  );
  await until(
    "!document.getElementById('audio').seeking&&Math.abs(document.getElementById('audio').currentTime-" +
      time +
      ")<.04",
  );
  await run(
    "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))",
  );
  return run(
    "(()=>{const c=document.getElementById('overlay'),d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let count=0,xsum=0,ysum=0;for(let i=0;i<d.length;i+=4)if(d[i]>150&&d[i+1]>40&&d[i+1]<190&&d[i+2]<130&&d[i+3]>100){count++;const p=i/4;xsum+=p%c.width;ysum+=Math.floor(p/c.width);}return {count,x:count?xsum/count:0,y:count?ysum/count:0,width:c.width,height:c.height};})()",
  );
}
async function fixture() {
  await upload("#videoFile", fixtures + "/tone-shift.wav");
  await until(
    'document.getElementById("uploadTitle").textContent==="tone-shift.wav"&&!document.getElementById("videoFile").disabled',
  );
}
async function pixels() {
  return run(
    "(()=>{const c=document.getElementById('overlay'),d=c.getContext('2d').getImageData(0,0,c.width,c.height).data,colors=new Set();let opaque=0,partial=0,total=0,x=0,y=0;for(let i=0;i<d.length;i+=4){const a=d[i+3];if(a===255){opaque++;if(colors.size<512)colors.add(d[i]+','+d[i+1]+','+d[i+2]);}else if(a>0)partial++;if(a>180){const p=i/4;total++;x+=p%c.width;y+=Math.floor(p/c.width);}}return {opaque,partial,colors:colors.size,total,x:total?x/total:0,y:total?y/total:0,width:c.width,height:c.height};})()",
  );
}
async function frame(time) {
  await seek(time);
  return pixels();
}
async function checkbox(id, value) {
  if (
    (await run(
      "document.getElementById(" + JSON.stringify(id) + ").checked",
    )) !== value
  )
    await click("#" + id);
}
try {
  await fs.mkdir(output, { recursive: true });
  await cdp("Page.enable");
  await cdp("Runtime.enable");
  await cdp("Network.enable");
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1100,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await run("localStorage.clear()");
  await reload();
  await change("trackType", "spectrum-bars");
  assert.equal(
    await run('document.querySelectorAll("[data-spectrum-preset]").length'),
    4,
  );
  await fixture();
  await spectrumReady();
  await change("resolution", "640,360");
  await change("spectrumGain", 1, "input");
  await change("previewMode", "transparent");
  const analyses = requests.filter((r) =>
    r.url.endsWith("/api/spectrum"),
  ).length;
  for (const kind of ["spectrum-bars", "spectrum-ring"]) {
    await change("trackType", kind);
    await spectrumReady();
    for (const preset of SPECTRUM_PRESETS) {
      await click('[data-spectrum-preset="' + preset.id + '"]');
      assert.equal(
        await run('document.getElementById("spectrumPresetName").textContent'),
        preset.name,
      );
      assert.equal(
        await run(
          'document.querySelector("[data-spectrum-preset=' +
            preset.id +
            ']").getAttribute("aria-pressed")',
        ),
        "true",
      );
      assert.equal(
        await run('document.getElementById("spectrumGain").value'),
        "1",
      );
      const sample = await frame(1.2);
      assert(
        sample.opaque > 50,
        JSON.stringify({ kind, preset: preset.id, sample }),
      );
      if (preset.style.spectrumGlow > 0)
        assert(sample.partial > 50, JSON.stringify(sample));
      if (preset.style.spectrumFill === "gradient")
        assert(sample.colors > 20, JSON.stringify(sample));
      await run(
        'document.getElementById("stylePreview").scrollIntoView({block:"center"})',
      );
      const screenshot = await cdp("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
      });
      await fs.writeFile(
        output + "/" + kind + "-" + preset.id + ".png",
        Buffer.from(screenshot.data, "base64"),
      );
    }
  }
  assert.equal(
    requests.filter((r) => r.url.endsWith("/api/spectrum")).length,
    analyses,
  );
  pass(
    "All four presets render both spectrum types with real audio, gradient colors and glow; style changes reuse one analysis",
  );
  await change("trackType", "spectrum-bars");
  await click('[data-spectrum-preset="ice"]');
  await run('document.querySelector(".spectrum-beauty").open=true');
  await checkbox("spectrumBaseline", false);
  await change("spectrumGlow", 0, "input");
  await change("spectrumFill", "solid");
  const solid = await frame(1.2);
  await change("spectrumFill", "gradient");
  const gradient = await pixels();
  assert(
    gradient.colors > solid.colors + 20,
    JSON.stringify({ solid, gradient }),
  );
  assert.equal(
    await run('document.getElementById("colorModeControls").hidden'),
    true,
  );
  await change("spectrumGlow", 90, "input");
  const glow = await pixels();
  assert(
    glow.partial > gradient.partial + 50,
    JSON.stringify({ gradient, glow }),
  );
  await change("spectrumGap", 70, "input");
  await change("spectrumCap", "square");
  assert.equal(
    await run('document.getElementById("spectrumPresetName").textContent'),
    "自定义",
  );
  assert.equal((await frame(3.5)).opaque, 0);
  assert.equal((await pixels()).partial, 0);
  await checkbox("spectrumBaseline", true);
  assert((await pixels()).opaque > 10);
  pass(
    "Fill, glow, spacing, square caps and baseline controls change actual pixels; silence clears energy and halo",
  );
  await change("trackType", "spectrum-ring");
  await checkbox("spectrumBaseline", false);
  await change("spectrumGlow", 0, "input");
  await change("spectrumRotation", 0, "input");
  const top = await frame(1.2);
  await change("spectrumRotation", 90, "input");
  const turned = await pixels();
  assert(
    Math.hypot(top.x - turned.x, top.y - turned.y) > 30,
    JSON.stringify({ top, turned }),
  );
  assert.equal(
    await run('document.getElementById("spectrumRotationControls").hidden'),
    false,
  );
  pass(
    "Ring rotation moves the real low-frequency energy and only appears for ring visualization",
  );
  await change("spectrumGlow", 65, "input");
  await change("spectrumGap", 42, "input");
  await change("spectrumRotation", 35, "input");
  let record = await saved();
  const expected = {
    spectrumFill: "gradient",
    spectrumGlow: 0.65,
    spectrumGap: 0.42,
    spectrumCap: "square",
    spectrumBaseline: false,
    spectrumRotation: 35,
  };
  for (const [key, value] of Object.entries(expected))
    assert.equal(record.project.style[key], value, key);
  await reload();
  await spectrumReady();
  for (const [key, value] of Object.entries({
    spectrumFill: "gradient",
    spectrumGlow: "65",
    spectrumGap: "42",
    spectrumCap: "square",
    spectrumRotation: "35",
  }))
    assert.equal(
      await run("document.getElementById(" + JSON.stringify(key) + ").value"),
      value,
      key,
    );
  assert.equal(
    await run('document.getElementById("spectrumBaseline").checked'),
    false,
  );
  pass(
    "Every beauty parameter survives backend project saving and full page restoration",
  );
  record = await saved();
  await fs.writeFile(
    output + "/beauty-project.json",
    JSON.stringify(record.project, null, 2),
  );
  await click('[data-spectrum-preset="mono"]');
  await upload("#projectFile", output + "/beauty-project.json");
  await until(
    'document.getElementById("spectrumGlow").value==="65"&&!document.getElementById("projectFile").disabled',
  );
  await spectrumReady();
  assert.equal(
    await run('document.getElementById("spectrumCap").value'),
    "square",
  );
  const legacy = JSON.parse(JSON.stringify(record.project));
  for (const key of Object.keys(expected)) delete legacy.style[key];
  await fs.writeFile(
    output + "/legacy-spectrum-project.json",
    JSON.stringify(legacy),
  );
  await upload("#projectFile", output + "/legacy-spectrum-project.json");
  await until(
    'document.getElementById("spectrumGlow").value==="0"&&!document.getElementById("projectFile").disabled',
  );
  await spectrumReady();
  assert.equal(
    await run('document.getElementById("spectrumFill").value'),
    "solid",
  );
  assert.equal(await run('document.getElementById("spectrumGap").value'), "30");
  assert.equal(
    await run('document.getElementById("spectrumBaseline").checked'),
    true,
  );
  pass(
    "Portable project JSON retains custom beauty parameters and older projects restore compatible defaults",
  );
  for (const kind of ["spectrum-bars", "spectrum-ring"]) {
    await change("trackType", kind);
    await click('[data-spectrum-preset="neon"]');
    await change("spectrumRotation", 35, "input");
    for (const mode of ["composite", "green", "transparent"]) {
      const before = await run(
        'document.querySelectorAll(".download-row").length',
      );
      await click("#openExport");
      await change("resolution", "640,360");
      await change("fps", 24);
      await run(
        'document.querySelector("input[name=mode][value=' +
          mode +
          ']").checked=true',
      );
      await change("exportName", "beauty-" + kind + "-" + mode, "input");
      await click("#startExport");
      await until(
        '!document.getElementById("openExport").disabled&&document.querySelectorAll(".download-row").length>' +
          before,
        120000,
      );
      const url = await run('document.querySelector(".download-row a").href');
      const response = await fetch(url);
      assert(response.ok);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert(bytes.length > 2000);
      const file =
        "beauty-" +
        kind +
        "-" +
        mode +
        (mode === "transparent" ? ".webm" : ".mp4");
      await fs.writeFile(output + "/" + file, bytes);
      const body = JSON.parse(
        requests
          .filter((r) => r.url.endsWith("/api/export") && r.method === "POST")
          .at(-1).body,
      );
      assert.equal(body.style.spectrumFill, "gradient");
      assert.equal(body.style.spectrumGlow, 0.7);
      assert.equal(body.style.spectrumRotation, 35);
      assert.equal(body.style.spectrumBaseline, false);
      await run(
        'new Promise((resolve,reject)=>{const v=document.createElement("video");v.muted=true;v.src=' +
          JSON.stringify(url) +
          ';v.onloadedmetadata=()=>{if(v.videoWidth!==640||v.videoHeight!==360||v.duration<3.9||v.duration>4.2){reject(Error("invalid metadata"));return;}v.currentTime=1.2;};v.onseeked=()=>v.play().then(()=>setTimeout(()=>{const ok=v.currentTime>1.25;v.pause();v.removeAttribute("src");v.load();ok?resolve(true):reject(Error("playback stalled"));},200)).catch(reject);v.onerror=()=>reject(Error("video decode failed"));})',
      );
      exports.push({
        kind,
        mode,
        file,
        size: bytes.length,
        style: body.style,
        mediaId: body.mediaId,
        url,
      });
    }
  }
  pass(
    "Six UI exports preserve beauty parameters, finish with audio, download and play in Chrome",
  );
  for (const width of [1280, 375]) {
    await cdp("Emulation.setDeviceMetricsOverride", {
      width,
      height: 950,
      deviceScaleFactor: 1,
      mobile: width < 500,
    });
    for (const kind of ["spectrum-bars", "spectrum-ring"]) {
      await change("trackType", kind);
      await run('document.querySelector(".spectrum-beauty").open=true');
      await frame(1.2);
      const size = await run(
        '(()=>{const p=document.getElementById("spectrumControls"),r=p.getBoundingClientRect();return {width:innerWidth,scroll:document.documentElement.scrollWidth,left:r.left,right:r.right,controls:[...p.querySelectorAll("input,select,button")].filter(e=>e.getClientRects().length).map(e=>({id:e.id,width:e.getBoundingClientRect().width,right:e.getBoundingClientRect().right}))};})()',
      );
      assert(
        size.scroll <= width + 1 && size.left >= 0 && size.right <= width + 1,
        JSON.stringify(size),
      );
      assert(
        size.controls.every((e) => e.width > 0 && e.right <= width + 1),
        JSON.stringify(size),
      );
      geometry.push({ kind, ...size });
      await run(
        'document.getElementById("spectrumControls").scrollIntoView({block:"start"})',
      );
      const shot = await cdp("Page.captureScreenshot", { format: "png" });
      await fs.writeFile(
        output + "/controls-" + kind + "-" + width + ".png",
        Buffer.from(shot.data, "base64"),
      );
    }
  }
  pass(
    "Expanded beauty controls and both visualizations fit 375px and 1280px layouts without horizontal overflow",
  );
  await change("trackType", "classic");
  assert.equal(
    await run('document.getElementById("spectrumControls").hidden'),
    true,
  );
  assert.equal(
    await run('document.getElementById("beatDesignControls").hidden'),
    false,
  );
  assert.equal(
    await run('document.getElementById("colorModeControls").hidden'),
    false,
  );
  assert.deepEqual(errors, []);
  pass(
    "Classic beat controls remain available and no JavaScript runtime exceptions occurred",
  );
  await fs.writeFile(
    output + "/browser-results.json",
    JSON.stringify(
      {
        recordedAt: new Date().toISOString(),
        passed: true,
        results,
        exports,
        geometry,
        errors,
      },
      null,
      2,
    ) + "\n",
  );
} catch (error) {
  await fs.writeFile(
    output + "/browser-results.json",
    JSON.stringify(
      {
        passed: false,
        error: String(error),
        stack: error.stack,
        results,
        exports,
        geometry,
        errors,
      },
      null,
      2,
    ) + "\n",
  );
  throw error;
} finally {
  ws.close();
}
