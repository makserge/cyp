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
var spectrum_pcm_exports = {};
__export(spectrum_pcm_exports, {
  CHUNK_MS: () => CHUNK_MS,
  FIFO_FRAME_BYTES: () => FIFO_FRAME_BYTES,
  FIFO_RATE: () => FIFO_RATE,
  PcmPacker: () => PcmPacker
});
module.exports = __toCommonJS(spectrum_pcm_exports);
const FIFO_RATE = 44100;
const FIFO_FRAME_BYTES = 4;
const CHUNK_MS = 40;
class PcmPacker {
  // chunkMs: length of a chunk (only the tests use another one than CHUNK_MS)
  constructor(chunkMs = CHUNK_MS) {
    this.rate = FIFO_RATE;
    this.channels = 1;
    this.filled = 0;
    // samples written into out
    this.carry = new Uint8Array(FIFO_FRAME_BYTES);
    // bytes of an unfinished stereo frame from the last push
    this.carried = 0;
    this.chunkFrames = Math.max(1, Math.round(FIFO_RATE * chunkMs / 1e3));
    this.out = new Int16Array(this.chunkFrames);
  }
  // Converts `length` bytes of `data` and returns the chunks that are complete now (usually zero or one, several after a
  // long gap). Every returned array is its own copy.
  push(data, length = data.length) {
    var _a, _b;
    const chunks = [];
    let i = 0;
    while (this.carried > 0 && this.carried < FIFO_FRAME_BYTES && i < length) {
      this.carry[this.carried++] = (_a = data[i++]) != null ? _a : 0;
    }
    if (this.carried == FIFO_FRAME_BYTES) {
      this.frame(s16(this.carry, 0), s16(this.carry, 2), chunks);
      this.carried = 0;
    }
    const end = i + Math.floor((length - i) / FIFO_FRAME_BYTES) * FIFO_FRAME_BYTES;
    for (; i < end; i += FIFO_FRAME_BYTES) {
      this.frame(s16(data, i), s16(data, i + 2), chunks);
    }
    while (i < length) {
      this.carry[this.carried++] = (_b = data[i++]) != null ? _b : 0;
    }
    return chunks;
  }
  // Forget the unfinished chunk and frame (the FIFO was closed or reopened: what follows is not contiguous)
  reset() {
    this.filled = 0;
    this.carried = 0;
  }
  frame(left, right, chunks) {
    this.out[this.filled++] = left + right >> 1;
    if (this.filled == this.out.length) {
      chunks.push(this.out);
      this.out = new Int16Array(this.out.length);
      this.filled = 0;
    }
  }
}
function s16(bytes, at) {
  var _a, _b;
  return (((_a = bytes[at]) != null ? _a : 0) | ((_b = bytes[at + 1]) != null ? _b : 0) << 8) << 16 >> 16;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  CHUNK_MS,
  FIFO_FRAME_BYTES,
  FIFO_RATE,
  PcmPacker
});
