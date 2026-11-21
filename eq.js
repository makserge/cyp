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
var eq_exports = {};
__export(eq_exports, {
  apply: () => apply,
  check: () => check,
  eqDevice: () => eqDevice,
  handle: () => handle,
  loadEq: () => loadEq,
  problem: () => problem,
  restore: () => restore,
  saveEq: () => saveEq,
  setRunner: () => setRunner,
  view: () => view
});
module.exports = __toCommonJS(eq_exports);
var fs = __toESM(require("fs"));
var path = __toESM(require("path"));
var import_child_process = require("child_process");
var import_eq_math = require("./eq-math.js");
var import_fs_safe = require("./fs-safe.js");
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._:=,-]{0,39}$/;
const AMIXER_TIMEOUT_MS = 5e3;
let run = (cmd, args) => new Promise((resolve, reject) => {
  (0, import_child_process.execFile)(cmd, args, { timeout: AMIXER_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
    if (error) {
      const e = error;
      e.stderr = String(stderr || "");
      reject(e);
    } else {
      resolve(String(stdout));
    }
  });
});
function setRunner(fn) {
  run = fn;
}
function envName(name, fallback) {
  const value = process.env[name];
  if (value === void 0 || value === "") {
    return fallback;
  }
  if (!SAFE_NAME.test(value)) {
    throw new Error(`${name} contains characters that are not allowed`);
  }
  return value;
}
function eqDevice() {
  return envName("EQ_DEVICE", "equal");
}
function deviceForMessage() {
  try {
    return eqDevice();
  } catch (e) {
    return "(invalid EQ_DEVICE)";
  }
}
function problem() {
  try {
    eqDevice();
    envName("EQ_CONTROL_DEVICE", "default");
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
function scale() {
  return (0, import_eq_math.scaleFromEnv)(process.env);
}
function optionalControl(name) {
  const value = process.env[name];
  return value && SAFE_NAME.test(value) ? value : "";
}
function optionalRange() {
  var _a;
  const match = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec((_a = process.env["EQ_PREAMP_RANGE_DB"]) != null ? _a : "");
  const min = match ? Number(match[1]) : -24;
  const max = match ? Number(match[2]) : 0;
  return min < max ? [min, max] : [-24, 0];
}
function settingsFile() {
  return process.env["EQ_SETTINGS"] || path.join(__dirname, "eq.json");
}
function loadEq() {
  try {
    return (0, import_eq_math.validateEq)(JSON.parse(fs.readFileSync(settingsFile(), "utf8")));
  } catch (e) {
    if (e.code != "ENOENT") {
      console.log("equaliser: eq.json is not readable, flat curve used:", String(e));
    }
    return (0, import_eq_math.flatSettings)();
  }
}
function saveEq(settings) {
  (0, import_fs_safe.writeFileAtomic)(settingsFile(), JSON.stringify(settings, null, 2));
}
function explain(error) {
  var _a, _b;
  const e = error;
  if (e.code === "ENOENT") {
    return "amixer was not found. Install it (Debian: sudo apt install alsa-utils libasound2-plugin-equal), see README, section ALSA equaliser.";
  }
  const text = `${(_a = e.stderr) != null ? _a : ""} ${(_b = e.message) != null ? _b : ""}`.trim();
  if (/Unknown PCM|Invalid card|Mixer attach|cannot find card|No such file/i.test(text)) {
    return `The ALSA device "${deviceForMessage()}" is not available: install libasound2-plugin-equal and define pcm.equal / ctl.equal in /etc/asound.conf (see README, section ALSA equaliser). amixer said: ${text.slice(0, 200)}`;
  }
  return `amixer failed: ${text.slice(0, 300)}`;
}
let availability = null;
async function check(force = false) {
  var _a;
  const wrong = problem();
  if (wrong) {
    return { ok: false, message: wrong };
  }
  if (!force && availability && Date.now() - availability.at < 5e3) {
    return availability;
  }
  let result;
  try {
    const out = await run("amixer", ["-D", eqDevice(), "scontrols"]);
    const missing = import_eq_math.BANDS.filter((b) => !out.includes(`'${b.control}'`));
    result = missing.length == 0 ? { ok: true, message: "" } : { ok: false, message: `The ALSA device "${eqDevice()}" has no equaliser bands: it is probably not the alsaequal plugin (missing "${(_a = missing[0]) == null ? void 0 : _a.control}").` };
  } catch (error) {
    result = { ok: false, message: explain(error) };
  }
  availability = { at: Date.now(), ...result };
  return result;
}
let queue = Promise.resolve();
async function sset(device, control, left, right) {
  const l = Math.round((0, import_eq_math.clamp)(left, 0, 100));
  const r = Math.round((0, import_eq_math.clamp)(right, 0, 100));
  await run("amixer", ["-D", device, "sset", control, `${l}%,${r}%`]);
}
async function applyNow(settings) {
  const state = await check(true);
  if (!state.ok) {
    return { applied: false, message: state.message };
  }
  try {
    const balanceControl = optionalControl("EQ_BALANCE_CONTROL");
    const preampControl = optionalControl("EQ_PREAMP_CONTROL");
    const controlDevice = envName("EQ_CONTROL_DEVICE", "default");
    const forBands = {
      ...settings,
      balance: balanceControl ? 0 : settings.balance,
      preamp: preampControl ? 0 : settings.preamp
    };
    for (const v of (0, import_eq_math.bandValues)(forBands, scale())) {
      await sset(eqDevice(), v.control, v.left, v.right);
    }
    if (balanceControl) {
      const b = settings.enabled ? settings.balance : 0;
      await sset(controlDevice, balanceControl, b > 0 ? 100 - b : 100, b < 0 ? 100 + b : 100);
    }
    if (preampControl) {
      const [min, max] = optionalRange();
      const db = settings.enabled ? (0, import_eq_math.clamp)(settings.preamp, min, max) : max;
      const percent = settings.enabled ? (db - min) / (max - min) * 100 : 100;
      await sset(controlDevice, preampControl, percent, percent);
    }
    return { applied: true, message: "" };
  } catch (error) {
    availability = null;
    return { applied: false, message: explain(error) };
  }
}
function apply(settings) {
  const next = queue.then(() => applyNow(settings));
  queue = next.catch(() => {
  });
  return next;
}
async function view(applied, message, settings = loadEq()) {
  let state;
  try {
    state = await check();
  } catch (error) {
    state = { ok: false, message: String(error) };
  }
  const sc = scale();
  return {
    available: state.ok,
    message: message || state.message,
    applied,
    device: deviceForMessage(),
    settings,
    presets: import_eq_math.PRESETS,
    neutralPercent: (0, import_eq_math.dbToPercent)(0, sc),
    pluginMinDb: (0, import_eq_math.pluginRangeDb)(sc)[0],
    pluginMaxDb: (0, import_eq_math.pluginRangeDb)(sc)[1],
    balanceMaxDb: import_eq_math.BALANCE_MAX_DB,
    clipRiskDb: import_eq_math.CLIP_RISK_DB
  };
}
async function applyAndSave(settings) {
  var _a;
  const result = await apply(settings);
  let message = result.message;
  try {
    saveEq(settings);
  } catch (error) {
    const e = error;
    console.log("equaliser: could not save eq.json:", String(error));
    message = `${message ? message + " " : ""}The settings could not be saved (${(_a = e.code) != null ? _a : String(error).slice(0, 80)}): they are lost when cyp restarts. Check that the folder of eq.json is writable (EQ_SETTINGS).`;
  }
  return view(result.applied, message, settings);
}
async function restore(log = console.log) {
  const settings = loadEq();
  if (!settings.enabled) {
    return;
  }
  const result = await apply(settings);
  log(result.applied ? "equaliser: saved settings applied" : `equaliser: not applied: ${result.message}`);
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
function isJsonRequest(request) {
  var _a;
  return String((_a = request.headers["content-type"]) != null ? _a : "").toLowerCase().startsWith("application/json");
}
function handle(request, response, url) {
  const pathname = url.pathname;
  if (pathname != "/eq" && pathname != "/eq/reset") {
    return false;
  }
  if (request.method == "GET" && pathname == "/eq") {
    view(false, "").then((v) => sendJson(response, 200, { ok: true, view: v })).catch((error) => sendJson(response, 503, { ok: false, error: `equaliser not available: ${String(error)}` }));
    return true;
  }
  if (request.method == "POST" && pathname == "/eq/reset") {
    request.resume().on("end", () => {
      applyAndSave((0, import_eq_math.flatSettings)()).then((v) => sendJson(response, 200, { ok: true, view: v })).catch((error) => sendJson(response, 500, { ok: false, error: `reset failed: ${String(error)}` }));
    });
    return true;
  }
  if (request.method == "POST" && pathname == "/eq") {
    if (!isJsonRequest(request)) {
      request.resume();
      sendJson(response, 415, { ok: false, error: "Content-Type must be application/json" });
      return true;
    }
    readBody(request).then(async (body) => {
      let settings;
      try {
        settings = (0, import_eq_math.validateEq)(JSON.parse(body || "{}"), loadEq());
      } catch (error) {
        return sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
      sendJson(response, 200, { ok: true, view: await applyAndSave(settings) });
    }).catch((error) => sendJson(response, /too large/.test(String(error)) ? 413 : 500, { ok: false, error: String(error) }));
    return true;
  }
  sendJson(response, 405, { ok: false, error: "method not allowed" });
  return true;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  apply,
  check,
  eqDevice,
  handle,
  loadEq,
  problem,
  restore,
  saveEq,
  setRunner,
  view
});
