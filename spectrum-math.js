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
var spectrum_math_exports = {};
__export(spectrum_math_exports, {
  BandMap: () => BandMap,
  BarState: () => BarState,
  ComplexFft: () => ComplexFft,
  DelayLine: () => DelayLine,
  FFT_SIZE: () => FFT_SIZE,
  F_MAX: () => F_MAX,
  F_MIN: () => F_MIN,
  HOP_MS: () => HOP_MS,
  PcmTail: () => PcmTail,
  RealFft: () => RealFft,
  SpectrumEngine: () => SpectrumEngine,
  agcStep: () => agcStep,
  bandEdges: () => bandEdges,
  bandPowers: () => bandPowers,
  fft: () => fft,
  fftSizeFromEnv: () => fftSizeFromEnv,
  hann: () => hann,
  levelOf: () => levelOf,
  pcm16StereoToMono: () => pcm16StereoToMono,
  pcm16StereoToMonoInto: () => pcm16StereoToMonoInto,
  toDb: () => toDb,
  warmUp: () => warmUp
});
module.exports = __toCommonJS(spectrum_math_exports);
var import_spectrum_frame = require("./spectrum-frame.js");
const FFT_SIZE = 2048;
const HOP_MS = 40;
const F_MIN = 20;
const F_MAX = 2e4;
const RANGE_DB = 54;
const AGC_HEADROOM_DB = 3;
const AGC_MIN_REF_DB = -50;
const AGC_ATTACK_MS = 60;
const SILENCE_DB = -90;
const TILT_DB_PER_OCTAVE = 1.5;
function fftSizeFromEnv(value, fallback = FFT_SIZE) {
  if (value === void 0 || !/^\d{3,4}$/.test(value.trim())) {
    return fallback;
  }
  const n = Number(value);
  return n >= 256 && n <= 8192 && (n & n - 1) === 0 ? n : fallback;
}
class ComplexFft {
  constructor(n) {
    this.n = n;
    if (n < 4 || n > 65536 || (n & n - 1) !== 0) {
      throw new Error("FFT size must be a power of two from 4 to 65536");
    }
    this.rev = new Uint16Array(n);
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) {
        j ^= bit;
      }
      j ^= bit;
      this.rev[i] = j;
    }
    this.cosT = new Float64Array(n / 2);
    this.sinT = new Float64Array(n / 2);
    for (let k = 0; k < n / 2; k++) {
      this.cosT[k] = Math.cos(2 * Math.PI * k / n);
      this.sinT[k] = -Math.sin(2 * Math.PI * k / n);
    }
  }
  // puts the input into bit-reversed order (in place)
  permute(re, im) {
    const rev = this.rev;
    for (let i = 1; i < this.n; i++) {
      const j = rev[i];
      if (i < j) {
        const tr = re[i];
        re[i] = re[j];
        re[j] = tr;
        const ti = im[i];
        im[i] = im[j];
        im[j] = ti;
      }
    }
  }
  // the butterflies, for input that is already in bit-reversed order
  butterflies(re, im) {
    const n = this.n;
    const cosT = this.cosT;
    const sinT = this.sinT;
    for (let i = 0; i < n; i += 2) {
      const b = i + 1;
      const xr = re[b];
      const xi = im[b];
      re[b] = re[i] - xr;
      im[b] = im[i] - xi;
      re[i] = re[i] + xr;
      im[i] = im[i] + xi;
    }
    for (let i = 0; i < n; i += 4) {
      const b0 = i + 2;
      const b1 = i + 3;
      const a1 = i + 1;
      let xr = re[b0];
      let xi = im[b0];
      re[b0] = re[i] - xr;
      im[b0] = im[i] - xi;
      re[i] = re[i] + xr;
      im[i] = im[i] + xi;
      xr = im[b1];
      xi = -re[b1];
      re[b1] = re[a1] - xr;
      im[b1] = im[a1] - xi;
      re[a1] = re[a1] + xr;
      im[a1] = im[a1] + xi;
    }
    for (let len = 8; len <= n; len <<= 1) {
      const half = len >> 1;
      const step = n / len;
      for (let i = 0; i < n; i += len) {
        for (let k = 0, t = 0; k < half; k++, t += step) {
          const a = i + k;
          const b = a + half;
          const wr = cosT[t];
          const wi = sinT[t];
          const br = re[b];
          const bi = im[b];
          const xr = br * wr - bi * wi;
          const xi = br * wi + bi * wr;
          const ar = re[a];
          const ai = im[a];
          re[b] = ar - xr;
          im[b] = ai - xi;
          re[a] = ar + xr;
          im[a] = ai + xi;
        }
      }
    }
  }
}
const plans = /* @__PURE__ */ new Map();
function planFor(n) {
  let plan = plans.get(n);
  if (!plan) {
    plan = new ComplexFft(n);
    plans.set(n, plan);
  }
  return plan;
}
function fft(re, im) {
  const plan = planFor(re.length);
  plan.permute(re, im);
  plan.butterflies(re, im);
}
class RealFft {
  // -sin(2*pi*k/n)
  constructor(n) {
    this.n = n;
    this.m = n / 2;
    this.plan = planFor(this.m);
    this.re = new Float64Array(this.m);
    this.im = new Float64Array(this.m);
    this.wr = new Float64Array(this.m + 1);
    this.wi = new Float64Array(this.m + 1);
    for (let k = 0; k <= this.m; k++) {
      this.wr[k] = Math.cos(2 * Math.PI * k / n);
      this.wi[k] = -Math.sin(2 * Math.PI * k / n);
    }
  }
  // takes n values from ring (a ring of the same power-of-two length, the oldest value at `start`), multiplied by window
  load(ring, start, window) {
    const m = this.m;
    const mask = this.n - 1;
    const rev = this.plan.rev;
    const re = this.re;
    const im = this.im;
    if (start === 0) {
      for (let k = 0, i = 0; k < m; k++, i += 2) {
        const j = rev[k];
        re[j] = ring[i] * window[i];
        im[j] = ring[i + 1] * window[i + 1];
      }
    } else {
      for (let k = 0, i = start; k < m; k++, i += 2) {
        const j = rev[k];
        re[j] = ring[i & mask] * window[2 * k];
        im[j] = ring[i + 1 & mask] * window[2 * k + 1];
      }
    }
  }
  // after load(): |X[k]|^2 * scale for k = 0..n/2 into out (length n/2 + 1)
  power(out, scale) {
    this.plan.butterflies(this.re, this.im);
    const m = this.m;
    const re = this.re;
    const im = this.im;
    const wr = this.wr;
    const wi = this.wi;
    for (let k = 0; k <= m; k++) {
      const k1 = k === m ? 0 : k;
      const k2 = k === 0 ? 0 : m - k;
      const zr = re[k1];
      const zi = im[k1];
      const yr = re[k2];
      const yi = im[k2];
      const er = (zr + yr) * 0.5;
      const ei = (zi - yi) * 0.5;
      const or = (zi + yi) * 0.5;
      const oi = (yr - zr) * 0.5;
      const c = wr[k];
      const s = wi[k];
      const xr = er + c * or - s * oi;
      const xi = ei + c * oi + s * or;
      out[k] = (xr * xr + xi * xi) * scale;
    }
  }
}
function hann(size) {
  const w = new Float64Array(size);
  for (let i = 0; i < size; i++) {
    w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / size);
  }
  return w;
}
function bandEdges(n = import_spectrum_frame.BANDS, fMin = F_MIN, fMax = F_MAX) {
  const edges = [];
  for (let i = 0; i <= n; i++) {
    edges.push(fMin * Math.pow(fMax / fMin, i / n));
  }
  return edges;
}
class BandMap {
  // start of the band in weights
  constructor(bins, sampleRate, edges) {
    const bw = sampleRate / ((bins - 1) * 2);
    this.bands = edges.length - 1;
    this.first = new Int32Array(this.bands);
    this.end = new Int32Array(this.bands);
    this.offset = new Int32Array(this.bands);
    const w = [];
    for (let b = 0; b < this.bands; b++) {
      const lo = edges[b];
      const hi = edges[b + 1];
      const first = Math.max(0, Math.floor(lo / bw - 0.5));
      const last = Math.min(bins - 1, Math.ceil(hi / bw + 0.5));
      this.first[b] = first;
      this.offset[b] = w.length;
      for (let k = first; k <= last; k++) {
        const overlap = Math.min(hi, (k + 0.5) * bw) - Math.max(lo, (k - 0.5) * bw);
        w.push(overlap > 0 ? overlap / bw : 0);
      }
      this.end[b] = w.length;
    }
    this.weights = Float64Array.from(w);
  }
  apply(binPower, out) {
    for (let b = 0; b < this.bands; b++) {
      let k = this.first[b];
      let sum = 0;
      for (let i = this.offset[b], e = this.end[b]; i < e; i++, k++) {
        sum += binPower[k] * this.weights[i];
      }
      out[b] = sum;
    }
  }
}
function bandPowers(binPower, sampleRate, edges) {
  const out = new Float64Array(edges.length - 1);
  new BandMap(binPower.length, sampleRate, edges).apply(binPower, out);
  return out;
}
function toDb(power) {
  return power > 1e-12 ? Math.max(SILENCE_DB, 10 * Math.log10(power)) : SILENCE_DB;
}
function agcStep(agc, loudestDb, dtMs, releaseMs) {
  const target = Math.max(loudestDb + AGC_HEADROOM_DB, AGC_MIN_REF_DB);
  const tau = target > agc.ref ? AGC_ATTACK_MS : releaseMs;
  agc.ref += (target - agc.ref) * (1 - Math.exp(-dtMs / tau));
}
function levelOf(db, refDb) {
  return Math.min(1, Math.max(0, (db - (refDb - RANGE_DB)) / RANGE_DB));
}
class BarState {
  constructor(bands) {
    this.bands = bands;
    this.level = new Float64Array(bands);
    this.peak = new Float64Array(bands);
    this.holdLeftMs = new Float64Array(bands);
  }
  // raw: 0..1 per band now. Bars jump up at once and fall at barFallPerSec; a peak marker follows the bar up,
  // stays for peakHoldMs, then falls at peakFallPerSec (never below the bar)
  step(raw, dtMs, s) {
    const dt = dtMs / 1e3;
    for (let i = 0; i < this.bands; i++) {
      const r = raw[i];
      const fallen = this.level[i] - s.barFallPerSec * dt;
      this.level[i] = Math.max(r, fallen, 0);
      if (this.level[i] >= this.peak[i]) {
        this.peak[i] = this.level[i];
        this.holdLeftMs[i] = s.peakHoldMs;
      } else if (this.holdLeftMs[i] > 0) {
        this.holdLeftMs[i] = this.holdLeftMs[i] - dtMs;
      } else {
        this.peak[i] = Math.max(this.level[i], this.peak[i] - s.peakFallPerSec * dt);
      }
    }
  }
  // segments lit per band and the segment of the peak marker (0 = none)
  quantize(segments) {
    const heights = new Uint8Array(this.bands);
    const peaks = new Uint8Array(this.bands);
    for (let i = 0; i < this.bands; i++) {
      const h = Math.round(this.level[i] * segments);
      heights[i] = h;
      const p = Math.round(this.peak[i] * segments);
      peaks[i] = p > h ? p : 0;
    }
    return { heights, peaks };
  }
  reset() {
    this.level.fill(0);
    this.peak.fill(0);
    this.holdLeftMs.fill(0);
  }
}
class SpectrumEngine {
  // samples since the last analysis (can be a part of a hop)
  constructor(sampleRate = 44100, hopMs = HOP_MS, fftSize = FFT_SIZE) {
    this.sampleRate = sampleRate;
    this.hopMs = hopMs;
    this.settings = (0, import_spectrum_frame.defaultSpectrumSettings)();
    this.bars = new BarState(import_spectrum_frame.BANDS);
    this.agc = { ref: AGC_MIN_REF_DB };
    this.bandPower = new Float64Array(import_spectrum_frame.BANDS);
    this.dbs = new Float64Array(import_spectrum_frame.BANDS);
    this.raw = new Float64Array(import_spectrum_frame.BANDS);
    this.pos = 0;
    // next write position in the ring (0..size-1); the oldest sample of a window is at pos
    this.sinceHop = 0;
    this.size = fftSize;
    this.mask = fftSize - 1;
    this.hopSamples = Math.max(1, Math.round(sampleRate * hopMs / 1e3));
    this.ring = new Float64Array(fftSize);
    this.window = hann(fftSize);
    this.rfft = new RealFft(fftSize);
    this.binPower = new Float64Array(fftSize / 2 + 1);
    this.edges = bandEdges();
    this.bandMap = new BandMap(fftSize / 2 + 1, sampleRate, this.edges);
    let windowSum = 0;
    for (let i = 0; i < fftSize; i++) {
      windowSum += this.window[i];
    }
    this.norm = 2 / windowSum * (2 / windowSum);
    this.tilt = new Float64Array(import_spectrum_frame.BANDS);
    for (let b = 0; b < import_spectrum_frame.BANDS; b++) {
      const centre = Math.sqrt(this.edges[b] * this.edges[b + 1]);
      this.tilt[b] = TILT_DB_PER_OCTAVE * Math.log2(centre / 1e3);
    }
  }
  get fftSize() {
    return this.size;
  }
  // samples of audio still needed until the next analysis is due
  get samplesUntilHop() {
    return Math.max(0, this.hopSamples - this.sinceHop);
  }
  setSettings(s) {
    this.settings = s;
  }
  reset() {
    this.ring.fill(0);
    this.pos = 0;
    this.sinceHop = 0;
    this.bars.reset();
    this.agc.ref = AGC_MIN_REF_DB;
  }
  // Adds samples (-1..1). `skipped` is the number of samples that came BEFORE these and were thrown away by the
  // caller (they count as elapsed time). Returns the frame of the newest window, or null if less than a hop has passed
  push(samples, skipped = 0) {
    const from = Math.max(0, samples.length - this.size);
    let p = this.pos;
    const ring = this.ring;
    const mask = this.mask;
    for (let i = from; i < samples.length; i++) {
      ring[p] = samples[i];
      p = p + 1 & mask;
    }
    this.pos = p;
    return this.advance(samples.length + skipped);
  }
  // `count` samples of silence (the bars fall to zero)
  pushSilence(count) {
    const n = Math.min(count, this.size);
    let p = this.pos;
    for (let i = 0; i < n; i++) {
      this.ring[p] = 0;
      p = p + 1 & this.mask;
    }
    this.pos = p;
    return this.advance(count);
  }
  advance(elapsed) {
    this.sinceHop += elapsed;
    if (this.sinceHop < this.hopSamples) {
      return null;
    }
    const hops = Math.floor(this.sinceHop / this.hopSamples);
    this.sinceHop -= hops * this.hopSamples;
    return this.analyse(hops * this.hopSamples * 1e3 / this.sampleRate);
  }
  analyse(dtMs) {
    this.rfft.load(this.ring, this.pos, this.window);
    this.rfft.power(this.binPower, this.norm);
    this.bandMap.apply(this.binPower, this.bandPower);
    const s = this.settings;
    const dbs = this.dbs;
    let loudest = SILENCE_DB;
    for (let b = 0; b < import_spectrum_frame.BANDS; b++) {
      const db = toDb(this.bandPower[b]) + this.tilt[b];
      dbs[b] = db;
      if (db > loudest) {
        loudest = db;
      }
    }
    if (s.agc) {
      agcStep(this.agc, loudest, dtMs, s.agcReleaseMs);
    }
    const ref = s.agc ? this.agc.ref : 0;
    const raw = this.raw;
    if (loudest > SILENCE_DB + 10) {
      for (let b = 0; b < import_spectrum_frame.BANDS; b++) {
        raw[b] = levelOf(dbs[b], ref);
      }
    } else {
      raw.fill(0);
    }
    this.bars.step(raw, dtMs, s);
    const { heights, peaks } = this.bars.quantize(s.segments);
    return { time: 0, segments: s.segments, heights, peaks };
  }
}
class DelayLine {
  constructor() {
    this.frames = [];
  }
  push(frame, nowMs) {
    this.frames.push({ at: nowMs, frame });
    if (this.frames.length > 200) {
      this.frames.shift();
    }
  }
  // The newest frame that is old enough, or null if none is (yet). Older ones are dropped.
  take(nowMs, delayMs) {
    const delay = Math.max(0, delayMs);
    let index = -1;
    for (let i = 0; i < this.frames.length; i++) {
      if (nowMs - this.frames[i].at >= delay) {
        index = i;
      } else {
        break;
      }
    }
    if (index < 0) {
      return null;
    }
    const item = this.frames[index];
    this.frames = this.frames.slice(index + 1);
    return item.frame;
  }
  clear() {
    this.frames = [];
  }
  get length() {
    return this.frames.length;
  }
}
function pcm16StereoToMono(bytes, previousRest = new Uint8Array(0)) {
  let data = bytes;
  if (previousRest.length > 0) {
    data = new Uint8Array(previousRest.length + bytes.length);
    data.set(previousRest, 0);
    data.set(bytes, previousRest.length);
  }
  const frames = Math.floor(data.length / 4);
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const o = i * 4;
    const l = (data[o] | data[o + 1] << 8) << 16 >> 16;
    const r = (data[o + 2] | data[o + 3] << 8) << 16 >> 16;
    samples[i] = (l + r) / 65536;
  }
  return { samples, rest: data.slice(frames * 4) };
}
function pcm16StereoToMonoInto(out, bytes, offset, frames) {
  for (let i = 0, o = offset; i < frames; i++, o += 4) {
    const l = (bytes[o] | bytes[o + 1] << 8) << 16 >> 16;
    const r = (bytes[o + 2] | bytes[o + 3] << 8) << 16 >> 16;
    out[i] = (l + r) / 65536;
  }
}
function warmUp(sampleRate = 44100, fftSize = FFT_SIZE, steps = 120) {
  const engine = new SpectrumEngine(sampleRate, HOP_MS, fftSize);
  const block = new Float32Array(engine.hopSamples);
  let seed = 12345;
  let phase = 0;
  let left = steps;
  return () => {
    if (left <= 0) {
      return false;
    }
    left--;
    for (let i = 0; i < block.length; i++) {
      seed = seed * 1103515245 + 12345 & 2147483647;
      block[i] = 0.3 * Math.sin(phase * 0.05) + 0.2 * Math.sin(phase * 0.31) + (seed / 2147483647 - 0.5) * 0.1;
      phase++;
    }
    engine.push(block);
    return left > 0;
  };
}
class PcmTail {
  // bytes appended since the last take()
  constructor(windowFrames) {
    this.windowFrames = windowFrames;
    this.len = 0;
    this.pos = 0;
    // stream position of the end of the tail
    this.pending = 0;
    this.cap = windowFrames * 4 + 4;
    this.tail = new Uint8Array(this.cap);
    this.mono = new Float32Array(windowFrames + 1);
  }
  get pendingFrames() {
    return this.pending >> 2;
  }
  append(bytes, n) {
    this.pos += n;
    this.pending += n;
    if (n >= this.cap) {
      this.tail.set(bytes.subarray(n - this.cap, n), 0);
      this.len = this.cap;
      return;
    }
    if (this.len + n > this.cap) {
      const drop = this.len + n - this.cap;
      this.tail.copyWithin(0, drop, this.len);
      this.len -= drop;
    }
    this.tail.set(bytes.subarray(0, n), this.len);
    this.len += n;
  }
  // The newest whole sample frames as mono (a view that is valid until the next take) and how many frames came before
  // them since the last take (thrown away, or the part of the stream before the first complete frame)
  take() {
    const skipHead = 4 - (this.pos - this.len & 3) & 3;
    const frames = Math.max(0, this.len - skipHead >> 2);
    pcm16StereoToMonoInto(this.mono, this.tail, skipHead, frames);
    const used = skipHead + frames * 4;
    this.tail.copyWithin(0, used, this.len);
    this.len -= used;
    const elapsed = this.pending >> 2;
    this.pending -= elapsed * 4;
    return { samples: this.mono.subarray(0, frames), skipped: Math.max(0, elapsed - frames) };
  }
  reset() {
    this.len = 0;
    this.pos = 0;
    this.pending = 0;
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  BandMap,
  BarState,
  ComplexFft,
  DelayLine,
  FFT_SIZE,
  F_MAX,
  F_MIN,
  HOP_MS,
  PcmTail,
  RealFft,
  SpectrumEngine,
  agcStep,
  bandEdges,
  bandPowers,
  fft,
  fftSizeFromEnv,
  hann,
  levelOf,
  pcm16StereoToMono,
  pcm16StereoToMonoInto,
  toDb,
  warmUp
});
