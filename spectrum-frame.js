"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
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
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var spectrum_frame_exports = {};
__export(spectrum_frame_exports, {
  BANDS: () => BANDS,
  FRAME_HEADER: () => FRAME_HEADER,
  FRAME_MAGIC: () => FRAME_MAGIC,
  FRAME_VERSION: () => FRAME_VERSION,
  SPECTRUM_LIMITS: () => SPECTRUM_LIMITS,
  decodeFrame: () => decodeFrame,
  defaultSpectrumSettings: () => defaultSpectrumSettings,
  enabledFromEnv: () => enabledFromEnv,
  encodeFrame: () => encodeFrame,
  isSpectrumState: () => isSpectrumState,
  spectrumGate: () => spectrumGate,
  validateSpectrum: () => validateSpectrum
});
module.exports = __toCommonJS(spectrum_frame_exports);
const BANDS = 32;
const FRAME_MAGIC = 83;
const FRAME_VERSION = 1;
const FRAME_HEADER = 8;
function defaultSpectrumSettings() {
  return { enabled: true, segments: 16, agc: true, agcReleaseMs: 4e3, peakHoldMs: 800, peakFallPerSec: 0.8, barFallPerSec: 4, offsetMs: 0 };
}
const SPECTRUM_LIMITS = {
  enabled: [0, 1],
  segments: [4, 48],
  agc: [0, 1],
  agcReleaseMs: [500, 3e4],
  peakHoldMs: [0, 3e3],
  peakFallPerSec: [0.1, 5],
  barFallPerSec: [0.5, 20],
  offsetMs: [-200, 500]
};
function validateSpectrum(input, base = defaultSpectrumSettings()) {
  if (typeof input != "object" || input === null || Array.isArray(input)) {
    throw new Error("the settings must be an object");
  }
  const data = input;
  const result = { ...base };
  for (const key of Object.keys(data)) {
    if (!(key in SPECTRUM_LIMITS)) {
      throw new Error(`unknown setting: ${key.slice(0, 40)}`);
    }
    const value = data[key];
    if (key == "agc" || key == "enabled") {
      if (typeof value != "boolean") {
        throw new Error(`${key} must be true or false`);
      }
      result[key] = value;
      continue;
    }
    const [min, max] = SPECTRUM_LIMITS[key];
    if (typeof value != "number" || !Number.isFinite(value)) {
      throw new Error(`${key} must be a number`);
    }
    if (value < min || value > max) {
      throw new Error(`${key} must be between ${min} and ${max}`);
    }
    result[key] = key == "segments" || key.endsWith("Ms") ? Math.round(value) : value;
  }
  return result;
}
function enabledFromEnv(value, saved) {
  if (value !== void 0 && ["0", "false", "off", "no"].includes(value.trim().toLowerCase())) {
    return false;
  }
  return saved;
}
function spectrumGate(enabled, connectedClients, visibleClients) {
  return { accept: enabled, read: enabled && visibleClients > 0, warmUp: enabled && connectedClients > 0 };
}
function encodeFrame(frame) {
  const bands = frame.heights.length;
  const out = new Uint8Array(FRAME_HEADER + bands * 2);
  const view = new DataView(out.buffer);
  out[0] = FRAME_MAGIC;
  out[1] = FRAME_VERSION;
  out[2] = bands;
  out[3] = frame.segments;
  view.setUint32(4, Math.floor(frame.time) >>> 0);
  out.set(frame.heights, FRAME_HEADER);
  out.set(frame.peaks, FRAME_HEADER + bands);
  return out;
}
function decodeFrame(buffer) {
  var _a, _b;
  if (buffer.byteLength < FRAME_HEADER) {
    return null;
  }
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (bytes[0] != FRAME_MAGIC || bytes[1] != FRAME_VERSION) {
    return null;
  }
  const bands = (_a = bytes[2]) != null ? _a : 0;
  if (bands == 0 || buffer.byteLength != FRAME_HEADER + bands * 2) {
    return null;
  }
  return {
    time: view.getUint32(4),
    segments: (_b = bytes[3]) != null ? _b : 0,
    heights: bytes.slice(FRAME_HEADER, FRAME_HEADER + bands),
    peaks: bytes.slice(FRAME_HEADER + bands)
  };
}
function isSpectrumState(data) {
  return typeof data == "object" && data !== null && "type" in data && data.type == "state" && "available" in data && typeof data.available == "boolean" && "playing" in data && typeof data.playing == "boolean" && "settings" in data && typeof data.settings == "object";
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  BANDS,
  FRAME_HEADER,
  FRAME_MAGIC,
  FRAME_VERSION,
  SPECTRUM_LIMITS,
  decodeFrame,
  defaultSpectrumSettings,
  enabledFromEnv,
  encodeFrame,
  isSpectrumState,
  spectrumGate,
  validateSpectrum
});
