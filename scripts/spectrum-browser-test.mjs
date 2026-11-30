import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";

// Disposable BEATBAR_DATA_DIR and a dedicated Chrome profile are required.
const base = process.env.BEATBAR_URL || "http://127.0.0.1:8000";
const output = "artifacts/spectrum-acceptance-20261130";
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
    await run('document.getElementById("spectrumControls").hidden'),
    false,
  );
  assert.equal(
    await run('document.getElementById("beatDesignControls").hidden'),
    true,
  );
  assert(
    await run(
      'document.getElementById("stylePreviewNote").textContent.includes("导入")',
    ),
  );
  await click("#openExport");
  assert.equal(
    await run('document.getElementById("exportDialog").open'),
    false,
  );
  pass(
    "Two spectrum types are selectable; no-media state explains importing audio and blocks export",
  );

  await fixture();
  await spectrumReady();
  assert.equal(
    await run('parseInt(document.getElementById("beatCount").textContent)'),
    0,
  );
  await change("resolution", "640,360");
  await change("color", "#ff8040", "input");
  await change("spectrumGain", 1, "input");
  // Repeated readbacks can change Chrome's rasterization path. Warm it up
  // before demanding exact pixels from a seek and its later replay.
  for (let index = 0; index < 4; index++) await seek(0.4);
  const spectrumRequests = requests.filter((r) =>
    r.url.endsWith("/api/spectrum"),
  ).length;
  pass(
    "Real audio generates ready spectrum automatically with zero beat markers",
  );
  const quiet = await seek(0.4),
    loud = await seek(1.2),
    high = await seek(2),
    silent = await seek(3.5);
  assert(
    quiet.count > 50 && loud.count > quiet.count * 1.1,
    JSON.stringify({ quiet, loud }),
  );
  assert(high.x > loud.x + high.width * 0.2, JSON.stringify({ high, loud }));
  assert.equal(silent.count, 0);
  assert.deepEqual(await seek(1.2), loud);
  pass(
    "Horizontal preview follows actual amplitude, low/high frequency position, silence and backward seeking",
  );
  await change("trackType", "spectrum-ring");
  await spectrumReady();
  assert.equal(
    await run('document.getElementById("barWidthControls").hidden'),
    true,
  );
  const ringLow = await seek(1.2),
    ringHigh = await seek(2),
    ringSilent = await seek(3.5);
  assert(ringLow.count > 50 && ringHigh.count > 50);
  assert(
    Math.hypot(ringHigh.x - ringLow.x, ringHigh.y - ringLow.y) > 40,
    JSON.stringify({ ringLow, ringHigh }),
  );
  assert.equal(ringSilent.count, 0);
  assert.equal(
    requests.filter((r) => r.url.endsWith("/api/spectrum")).length,
    spectrumRequests,
  );
  pass(
    "Ring preview changes energy direction with frequency; switching types reuses analyzed audio",
  );
  await change("spectrumBands", 64);
  await change("spectrumGain", 2.25, "input");
  await change("spectrumScale", 75, "input");
  await change("colorMode", "alternate");
  let record = await saved();
  assert.equal(record.project.style.trackType, "spectrum-ring");
  assert.equal(record.project.style.spectrumBands, 64);
  assert.equal(record.project.style.spectrumGain, 2.25);
  assert.equal(record.project.style.spectrumScale, 0.75);
  assert.equal(record.project.beats.length, 0);
  await reload();
  await spectrumReady();
  for (const [id, value] of [
    ["trackType", "spectrum-ring"],
    ["spectrumBands", "64"],
    ["spectrumGain", "2.25"],
    ["spectrumScale", "75"],
    ["colorMode", "alternate"],
  ])
    assert.equal(
      await run("document.getElementById(" + JSON.stringify(id) + ").value"),
      value,
    );
  pass(
    "Ring type, bands, gain, extent and colors survive project autosave and full page restoration",
  );
  await change("trackType", "spectrum-bars");
  await change("spectrumBands", 16);
  await change("colorMode", "solid");
  record = await saved();
  await fs.writeFile(
    output + "/spectrum-project.json",
    JSON.stringify(record.project),
  );
  await change("trackType", "classic");
  await upload("#projectFile", output + "/spectrum-project.json");
  await until(
    'document.getElementById("trackType").value==="spectrum-bars"&&!document.getElementById("projectFile").disabled',
  );
  await spectrumReady();
  assert.equal(
    await run('document.getElementById("spectrumBands").value'),
    "16",
  );
  assert.equal(
    await run('parseInt(document.getElementById("beatCount").textContent)'),
    0,
  );
  pass(
    "Horizontal spectrum survives portable project JSON import with empty beats and restored media",
  );

  await change("spectrumBands", 32);
  await change("spectrumGain", 1, "input");
  await change("spectrumScale", 60, "input");
  for (const kind of ["spectrum-bars", "spectrum-ring"]) {
    await change("trackType", kind);
    await spectrumReady();
    for (const mode of ["composite", "green", "transparent"]) {
      const before = await run(
        'document.querySelectorAll(".download-row").length',
      );
      await click("#openExport");
      assert(await run('document.getElementById("exportDialog").open'));
      await change("resolution", "640,360");
      await change("fps", 24);
      await run(
        "document.querySelector('input[name=mode][value=" +
          mode +
          "]').checked=true",
      );
      await change("exportName", kind + "-" + mode, "input");
      await click("#startExport");
      await until(
        '!document.getElementById("openExport").disabled&&document.querySelectorAll(".download-row").length>' +
          before,
        90000,
      );
      const url = await run('document.querySelector(".download-row a").href');
      const response = await fetch(url);
      assert(response.ok);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert(bytes.length > 2000);
      exports.push({ kind, mode, url, size: bytes.length });
      await run(
        "new Promise((resolve,reject)=>{const v=document.createElement('video');v.muted=true;v.src=" +
          JSON.stringify(url) +
          ";v.onloadedmetadata=()=>{if(v.videoWidth!==640||v.videoHeight!==360||v.duration<3.9||v.duration>4.2){reject(Error('invalid dimensions or duration'));return;}v.currentTime=.5;};v.onseeked=()=>v.play().then(()=>setTimeout(()=>{const ok=v.currentTime>.55;v.pause();v.removeAttribute('src');v.load();ok?resolve(true):reject(Error('playback stalled'));},180)).catch(reject);v.onerror=()=>reject(Error('video decode failed'));})",
      );
    }
  }
  pass(
    "All six UI exports complete without beat markers and play in Chrome at 640x360 / 24 FPS",
  );

  await change("trackType", "classic");
  await cdp("Fetch.enable", {
    patterns: [{ urlPattern: "*/api/spectrum", requestStage: "Request" }],
  });
  await fixture();
  spectrumAction = "fail";
  await change("trackType", "spectrum-bars");
  await until(
    'document.getElementById("spectrumStatus").dataset.status==="error"&&!document.getElementById("retrySpectrum").hidden',
  );
  assert(
    await run(
      'document.getElementById("spectrumStatus").textContent.includes("503")||document.getElementById("spectrumStatus").textContent.includes("unavailable")',
    ),
  );
  assert.equal((await seek(1.2)).count, 0);
  await click("#retrySpectrum");
  await spectrumReady();
  pass(
    "Failed spectrum request clears old preview, shows the error and retries successfully",
  );
  await change("trackType", "classic");
  await fixture();
  spectrumAction = "hold";
  await change("trackType", "spectrum-ring");
  await until(() => !!heldRequest);
  await until('!document.getElementById("cancelSpectrum").hidden');
  await click("#cancelSpectrum");
  assert.equal(
    await run('document.getElementById("spectrumStatus").dataset.status'),
    "error",
  );
  const cancelCount = requests.filter((r) => r.url.endsWith("/cancel")).length;
  await cdp("Fetch.continueRequest", { requestId: heldRequest });
  heldRequest = null;
  await until(
    () =>
      requests.filter((r) => r.url.endsWith("/cancel")).length > cancelCount,
  );
  await click("#retrySpectrum");
  await spectrumReady();
  await cdp("Fetch.disable");
  pass(
    "Cancel during an outstanding analysis prevents stale activation and cancels its late server job",
  );

  await upload("#videoFile", fixtures + "/no-audio.mp4");
  await until(
    'document.getElementById("uploadTitle").textContent==="no-audio.mp4"&&!document.getElementById("videoFile").disabled',
  );
  await until(
    'document.getElementById("spectrumStatus").dataset.status==="unsupported"',
  );
  await click("#openExport");
  assert.equal(
    await run('document.getElementById("exportDialog").open'),
    false,
  );
  assert(
    await run(
      'document.getElementById("toast").textContent.includes("没有音轨")',
    ),
  );
  pass(
    "Silent video reports missing audio and refuses spectrum export before creating a job",
  );

  await fixture();
  await spectrumReady();
  await change("colorMode", "solid");
  await seek(1.2);
  for (const width of [1280, 375]) {
    await cdp("Emulation.setDeviceMetricsOverride", {
      width,
      height: 950,
      deviceScaleFactor: 1,
      mobile: width < 500,
    });
    for (const kind of ["spectrum-bars", "spectrum-ring"]) {
      await change("trackType", kind);
      const size = await run(
        "(()=>{const c=document.getElementById('spectrumControls'),r=c.getBoundingClientRect();return {width:innerWidth,scroll:document.documentElement.scrollWidth,left:r.left,right:r.right,controlWidth:r.width,visible:getComputedStyle(c).display!=='none'};})()",
      );
      assert(
        size.scroll <= size.width + 1 &&
          size.left >= 0 &&
          size.right <= size.width + 1 &&
          size.controlWidth > 200 &&
          size.visible,
        JSON.stringify(size),
      );
      geometry.push({ kind, ...size });
      await run(
        "document.getElementById('spectrumControls').scrollIntoView({block:'start'})",
      );
      const shot = await cdp("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
      });
      await fs.writeFile(
        output + "/" + kind + "-" + width + ".png",
        Buffer.from(shot.data, "base64"),
      );
    }
  }
  pass(
    "Both spectrum panels fit 375px mobile and 1280px desktop layouts without horizontal overflow",
  );
  await cdp("Emulation.clearDeviceMetricsOverride");
  await change("trackType", "classic");
  assert.equal(
    await run('document.getElementById("beatDesignControls").hidden'),
    false,
  );
  assert.equal(
    await run('document.getElementById("spectrumControls").hidden'),
    true,
  );
  assert.deepEqual(errors, []);
  pass(
    "Switching back restores beat-design controls with zero uncaught JavaScript exceptions",
  );
  await fs.writeFile(
    output + "/browser-results.json",
    JSON.stringify(
      { passed: true, results, exports, geometry, errors, requests },
      null,
      2,
    ) + "\n",
  );
} finally {
  if (heldRequest)
    await cdp("Fetch.continueRequest", { requestId: heldRequest }).catch(
      () => {},
    );
  await cdp("Fetch.disable").catch(() => {});
  await cdp("Emulation.clearDeviceMetricsOverride").catch(() => {});
  ws.close();
}
