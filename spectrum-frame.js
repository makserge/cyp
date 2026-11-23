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
  PCM_HEADER: () => PCM_HEADER,
  PCM_MAGIC: () => PCM_MAGIC,
  PCM_VERSION: () => PCM_VERSION,
  decodePcm: () => decodePcm,
  encodePcm: () => encodePcm,
  isSpectrumState: () => isSpectrumState,
  parseVisible: () => parseVisible
});
module.exports = __toCommonJS(spectrum_frame_exports);
const PCM_MAGIC = 80;
const PCM_VERSION = 1;
const PCM_HEADER = 12;
function encodePcm(frame) {
  var _a;
  const out = new Uint8Array(PCM_HEADER + frame.samples.length * 2);
  const view = new DataView(out.buffer);
  out[0] = PCM_MAGIC;
  out[1] = PCM_VERSION;
  out[2] = frame.channels;
  view.setUint32(4, frame.rate >>> 0);
  view.setUint32(8, frame.seq >>> 0);
  for (let i = 0; i < frame.samples.length; i++) {
    view.setInt16(PCM_HEADER + i * 2, (_a = frame.samples[i]) != null ? _a : 0, true);
  }
  return out;
}
function decodePcm(buffer) {
  var _a;
  if (buffer.byteLength < PCM_HEADER) {
    return null;
  }
  const bytes = new Uint8Array(buffer);
  if (bytes[0] != PCM_MAGIC || bytes[1] != PCM_VERSION) {
    return null;
  }
  const channels = (_a = bytes[2]) != null ? _a : 0;
  const payload = buffer.byteLength - PCM_HEADER;
  if (channels != 1 && channels != 2 || payload % (2 * channels) != 0) {
    return null;
  }
  const view = new DataView(buffer);
  const rate = view.getUint32(4);
  if (rate < 8e3 || rate > 96e3) {
    return null;
  }
  const samples = new Int16Array(payload / 2);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = view.getInt16(PCM_HEADER + i * 2, true);
  }
  return { channels, rate, seq: view.getUint32(8), samples };
}
function isSpectrumState(data) {
  return typeof data == "object" && data !== null && "type" in data && data.type == "state" && "available" in data && typeof data.available == "boolean" && "playing" in data && typeof data.playing == "boolean";
}
function parseVisible(text) {
  try {
    const data = JSON.parse(text);
    if (typeof data != "object" || data === null || !("visible" in data) || typeof data.visible != "boolean") {
      return null;
    }
    return { visible: data.visible };
  } catch (e) {
    return null;
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  PCM_HEADER,
  PCM_MAGIC,
  PCM_VERSION,
  decodePcm,
  encodePcm,
  isSpectrumState,
  parseVisible
});
