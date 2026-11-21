"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var spectrum_exports = {};
__export(spectrum_exports, {
  attach: () => attach,
  fifoPath: () => fifoPath,
  handle: () => handle,
  loadSettings: () => loadSettings,
  view: () => view
});
module.exports = __toCommonJS(spectrum_exports);
var fs = __toESM(require("fs"));
var path = __toESM(require("path"));
var import_websocket = require("websocket");
var import_perf_hooks = require("perf_hooks");
var import_spectrum_math = require("./spectrum-math.js");
var import_spectrum_frame = require("./spectrum-frame.js");
var import_fs_safe = require("./fs-safe.js");
var import_loop_guard = require("./loop-guard.js");
const TICK_MS = 20;
const MIN_TICK_MS = 5;
const MIN_FRAME_GAP_MS = 35;
const BUSY_FACTOR = 4;
const IDLE_MS = 400;
const RETRY_FIFO_MS = 3e3;
const RETRY_EOF_MS = 300;
const READ_BYTES = 16384;
const MAX_READS_PER_TICK = 4;
const MAX_BUFFERED = 16384;
const SAMPLE_RATE = 44100;
function fifoPath() {
  return process.env["SPECTRUM_FIFO"] || "/run/mpd/spectrum.fifo";
}
function settingsFile() {
  return process.env["SPECTRUM_SETTINGS"] || path.join(__dirname, "spectrum.json");
}
function loadSettings() {
  try {
    return (0, import_spectrum_frame.validateSpectrum)(JSON.parse(fs.readFileSync(settingsFile(), "utf8")));
  } catch (e) {
    return (0, import_spectrum_frame.defaultSpectrumSettings)();
  }
}
let settings = loadSettings();
settings = { ...settings, enabled: (0, import_spectrum_frame.enabledFromEnv)(process.env["SPECTRUM_ENABLED"], settings.enabled) };
const engine = new import_spectrum_math.SpectrumEngine(SAMPLE_RATE, import_spectrum_math.HOP_MS, (0, import_spectrum_math.fftSizeFromEnv)(process.env["SPECTRUM_FFT"]));
const tail = new import_spectrum_math.PcmTail(engine.fftSize);
const readBuf = Buffer.allocUnsafe(READ_BYTES);
engine.setSettings(settings);
const delay = new import_spectrum_math.DelayLine();
const started = Date.now();
let warmStep = null;
let warmDone = false;
let warmTimer = null;
function warmNext() {
  warmTimer = null;
  if (!(0, import_spectrum_frame.spectrumGate)(settings.enabled, clients.size, 0).warmUp || !warmStep) {
    return;
  }
  try {
    if (warmStep()) {
      warmTimer = setTimeout(warmNext, import_spectrum_math.HOP_MS);
      warmTimer.unref();
    } else {
      warmDone = true;
      warmStep = null;
    }
  } catch (e) {
    warmDone = true;
    warmStep = null;
  }
}
function updateWarmUp() {
  const allowed = (0, import_spectrum_frame.spectrumGate)(settings.enabled, clients.size, 0).warmUp;
  if (allowed && !warmDone && !warmTimer) {
    if (!warmStep) {
      warmStep = (0, import_spectrum_math.warmUp)(SAMPLE_RATE, engine.fftSize);
    }
    warmTimer = setTimeout(warmNext, 3e3);
    warmTimer.unref();
  } else if (!allowed && warmTimer) {
    clearTimeout(warmTimer);
    warmTimer = null;
  }
}
const clients = /* @__PURE__ */ new Set();
let fd = null;
let lastSentAt = 0;
let lastDataAt = 0;
let retryAt = 0;
let playing = false;
let fifoMessage = "";
let lastTick = 0;
let silentSent = true;
function wanted() {
  let visible = 0;
  for (const c of clients) {
    if (c.visible) {
      visible++;
    }
  }
  return (0, import_spectrum_frame.spectrumGate)(settings.enabled, clients.size, visible).read;
}
function fifoExists() {
  if (!settings.enabled) {
    return false;
  }
  try {
    return fs.statSync(fifoPath()).isFIFO();
  } catch (e) {
    return false;
  }
}
function missingMessage() {
  return `No FIFO at ${fifoPath()}. Add an output of type "fifo" to mpd.conf (see README, section Spectrum analyser) and restart MPD.`;
}
function state() {
  const available = fifoExists();
  return { type: "state", available, playing, message: available || !settings.enabled ? "" : missingMessage(), settings };
}
function broadcastState() {
  const text = JSON.stringify(state());
  for (const c of clients) {
    try {
      c.conn.sendUTF(text);
    } catch (e) {
    }
  }
}
function closeFifo() {
  if (fd !== null) {
    try {
      fs.closeSync(fd);
    } catch (e) {
    }
    fd = null;
  }
  tail.reset();
}
function stop() {
  closeFifo();
  delay.clear();
  if (playing) {
    playing = false;
  }
  silentSent = true;
}
function openFifo() {
  try {
    const opened = fs.openSync(fifoPath(), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    if (!fs.fstatSync(opened).isFIFO()) {
      fs.closeSync(opened);
      fifoMessage = `${fifoPath()} is not a FIFO`;
      return false;
    }
    fd = opened;
    fifoMessage = "";
    return true;
  } catch (e) {
    fifoMessage = missingMessage();
    return false;
  }
}
function readFifo(handle2) {
  return new Promise((resolve) => {
    fs.read(handle2, readBuf, 0, READ_BYTES, null, (error, bytesRead) => {
      if (error) {
        resolve(error.code == "EAGAIN" ? { kind: "empty" } : { kind: "eof" });
      } else if (bytesRead === 0) {
        resolve({ kind: "eof" });
      } else {
        resolve({ kind: "data", bytes: bytesRead });
      }
    });
  });
}
function analyseTail() {
  const begin = import_perf_hooks.performance.now();
  const { samples, skipped } = tail.take();
  const frame = engine.push(samples, skipped);
  return { frame, ms: import_perf_hooks.performance.now() - begin };
}
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));
function send(frame) {
  for (const c of clients) {
    if (!c.visible) {
      continue;
    }
    if (c.conn.socket.writableLength > MAX_BUFFERED) {
      continue;
    }
    try {
      c.conn.sendBytes(frame);
    } catch (e) {
    }
  }
}
async function tick() {
  if (!wanted()) {
    return null;
  }
  const begin = import_perf_hooks.performance.now();
  const now = Date.now();
  const elapsed = lastTick ? Math.min(250, now - lastTick) : TICK_MS;
  lastTick = now;
  let delayMs = TICK_MS;
  let analysisMs = 0;
  if (fd === null && now >= retryAt) {
    if (!openFifo()) {
      retryAt = now + RETRY_FIFO_MS;
      if (playing) {
        playing = false;
        broadcastState();
      }
    }
  }
  let gotData = false;
  if (fd !== null) {
    let eof = false;
    for (let i = 0; i < MAX_READS_PER_TICK && fd !== null; i++) {
      if (i > 0) {
        await yieldToLoop();
      }
      const result = await readFifo(fd);
      if (result.kind == "empty") {
        break;
      }
      if (result.kind == "eof") {
        eof = true;
        break;
      }
      gotData = true;
      tail.append(readBuf, result.bytes);
      if (result.bytes < READ_BYTES) {
        break;
      }
    }
    if (gotData && tail.pendingFrames >= engine.samplesUntilHop) {
      const done = analyseTail();
      analysisMs = done.ms;
      if (done.frame) {
        delay.push(done.frame, Date.now());
        silentSent = false;
      }
    }
    if (eof) {
      closeFifo();
      retryAt = now + RETRY_EOF_MS;
    }
  } else if (now < retryAt) {
    delayMs = Math.min(TICK_MS * 2, retryAt - now);
  }
  if (gotData) {
    lastDataAt = now;
    if (!playing) {
      playing = true;
      broadcastState();
    }
  } else if (now - lastDataAt > IDLE_MS) {
    if (playing) {
      playing = false;
      broadcastState();
    }
    if (!silentSent) {
      const start = import_perf_hooks.performance.now();
      const frame = engine.pushSilence(Math.round(SAMPLE_RATE * elapsed / 1e3));
      analysisMs = import_perf_hooks.performance.now() - start;
      if (frame) {
        delay.push(frame, Date.now());
        if (frame.heights.every((h) => h == 0) && frame.peaks.every((p) => p == 0)) {
          silentSent = true;
        }
      }
    }
  }
  const t = Date.now();
  if (t - lastSentAt >= MIN_FRAME_GAP_MS) {
    const ready = delay.take(t, settings.offsetMs);
    if (ready) {
      send((0, import_spectrum_frame.encodeFrame)({ ...ready, time: t - started }));
      lastSentAt = t;
    }
  }
  const idle = !gotData && silentSent && delay.length == 0;
  if (idle) {
    return Math.max(delayMs, 100);
  }
  const spent = import_perf_hooks.performance.now() - begin;
  return Math.max(MIN_TICK_MS, delayMs - spent, analysisMs * BUSY_FACTOR);
}
const loop = new import_loop_guard.SingleLoop(tick, stop, (e) => console.log("spectrum:", e));
function update() {
  updateWarmUp();
  if (wanted()) {
    if (!loop.active) {
      lastTick = 0;
    }
    loop.kick();
  } else {
    loop.halt();
  }
}
function onVisibleMessage(client, text) {
  try {
    const data = JSON.parse(text);
    if (typeof data == "object" && data !== null && "visible" in data && typeof data.visible == "boolean") {
      client.visible = data.visible;
      update();
    }
  } catch (e) {
  }
}
function attach(upgradeServer, requestValidator) {
  const wsServer = new import_websocket.server({ httpServer: upgradeServer, autoAcceptConnections: false, maxReceivedFrameSize: 4096, maxReceivedMessageSize: 4096 });
  wsServer.on("request", (request) => {
    if (!(0, import_spectrum_frame.spectrumGate)(settings.enabled, clients.size, 0).accept) {
      return request.reject(503, "Spectrum analyser is disabled");
    }
    if (!requestValidator(request)) {
      return request.reject();
    }
    const conn = request.accept();
    const client = { conn, visible: false };
    clients.add(client);
    conn.on("message", (message) => {
      if (message.type == "utf8" && message.utf8Data) {
        onVisibleMessage(client, message.utf8Data);
      }
    });
    const gone = () => {
      clients.delete(client);
      update();
    };
    conn.on("close", gone);
    conn.on("error", gone);
    conn.sendUTF(JSON.stringify(state()));
    update();
  });
}
function closeAllClients() {
  broadcastState();
  for (const c of [...clients]) {
    try {
      c.conn.close(1e3, "Spectrum analyser is disabled");
    } catch (e) {
    }
  }
  clients.clear();
}
function view() {
  const available = fifoExists();
  const message = !settings.enabled ? "" : available ? fifoMessage : missingMessage();
  return { settings, fifoPath: fifoPath(), available, message };
}
function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 4096) {
        reject(new Error("request too large"));
        request.destroy();
      }
    });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}
function sendJson(response, status, data) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(data));
}
function handle(request, response, url) {
  var _a;
  if (url.pathname != "/spectrum/settings") {
    return false;
  }
  if (request.method == "GET") {
    sendJson(response, 200, { ok: true, view: view() });
    return true;
  }
  if (request.method == "POST") {
    if (!String((_a = request.headers["content-type"]) != null ? _a : "").toLowerCase().startsWith("application/json")) {
      request.resume();
      sendJson(response, 415, { ok: false, error: "Content-Type must be application/json" });
      return true;
    }
    readBody(request).then((body) => {
      let next;
      try {
        next = (0, import_spectrum_frame.validateSpectrum)(JSON.parse(body || "{}"), settings);
      } catch (error) {
        return sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
      const wasEnabled = settings.enabled;
      settings = next;
      engine.setSettings(settings);
      try {
        (0, import_fs_safe.writeFileAtomic)(settingsFile(), JSON.stringify(settings, null, 2));
      } catch (e) {
        console.log("spectrum: could not save the settings:", e);
      }
      if (wasEnabled && !settings.enabled) {
        closeAllClients();
      } else {
        broadcastState();
      }
      update();
      sendJson(response, 200, { ok: true, view: view() });
    }).catch((error) => sendJson(response, 400, { ok: false, error: String(error) }));
    return true;
  }
  sendJson(response, 405, { ok: false, error: "method not allowed" });
  return true;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  attach,
  fifoPath,
  handle,
  loadSettings,
  view
});
