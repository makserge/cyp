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
var transfer_exports = {};
__export(transfer_exports, {
  Controller: () => Controller,
  Http: () => Http,
  MAX_STREAMS: () => MAX_STREAMS,
  MiB: () => MiB,
  RANGES_SUFFIX: () => RANGES_SUFFIX,
  RangeMap: () => RangeMap,
  SpeedEwma: () => SpeedEwma,
  SyncError: () => SyncError,
  TransferEngine: () => TransferEngine,
  cleanStaleParts: () => cleanStaleParts,
  diskProbe: () => diskProbe,
  etaOf: () => etaOf,
  parseContentRange: () => parseContentRange
});
module.exports = __toCommonJS(transfer_exports);
var crypto = __toESM(require("crypto"));
var fs = __toESM(require("fs"));
var http = __toESM(require("http"));
var https = __toESM(require("https"));
var path = __toESM(require("path"));
var import_fs_safe = require("./fs-safe.js");
const MiB = 1024 * 1024;
const MAX_STREAMS = 8;
const LEGACY_MAX_STREAMS = 4;
const WINDOW_MS = 3e3;
const RE_PROBE_WINDOWS = 20;
const BEST_DECAY_PER_WINDOW = Math.pow(0.98, WINDOW_MS / 6e4);
const RANGE_THRESHOLD = 32 * MiB;
const SEGMENT_MIN = 8 * MiB;
const SEGMENT_MAX = 64 * MiB;
const STEAL_MIN = 4 * MiB;
const BUFFER_BYTES = 1 * MiB;
const PERSIST_BYTES = 32 * MiB;
const PERSIST_MS = 5e3;
const MAX_RETRIES = 3;
const MAX_BUSY_WAIT_FACTOR = 120;
const PART_MAX_AGE_MS = 7 * 24 * 3600 * 1e3;
const PROBE_MIN_BYTES = 200 * MiB;
const PROBE_MIN_FILES = 50;
const RANGES_SUFFIX = ".ranges.json";
class SyncError extends Error {
  constructor(message, retryable) {
    super(message);
    this.stopped = false;
    this.restart = false;
    // a ranged transfer cannot go on (server ignores ranges / the file changed): start again as one stream
    this.status = 0;
    this.retryAfterMs = 0;
    this.retryable = retryable;
  }
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
function stoppedError() {
  const error = new SyncError("stopped", false);
  error.stopped = true;
  return error;
}
function restartError(message) {
  const error = new SyncError(message, false);
  error.restart = true;
  return error;
}
class TaskDead extends Error {
}
function toSyncError(error) {
  if (error instanceof SyncError) {
    return error;
  }
  const code = error == null ? void 0 : error.code;
  if (code == "ECONNRESET" || code == "ERR_STREAM_PREMATURE_CLOSE" || code == "EPIPE" || code == "ETIMEDOUT" || code == "ECONNREFUSED") {
    return new SyncError(`connection lost: ${errorMessage(error)}`, true);
  }
  if (code === void 0 && /aborted|premature close|socket hang up/i.test(errorMessage(error))) {
    return new SyncError(`connection lost: ${errorMessage(error)}`, true);
  }
  return new SyncError(`write failed: ${errorMessage(error)}`, false);
}
class Controller {
  constructor(k0, kMax, ceiling = null) {
    this.last = "none";
    this.hold = 0;
    this.prev = 0;
    this.sinceUp = RE_PROBE_WINDOWS - 1;
    // the first full window may already try one more stream
    this.low = 0;
    this.kMax = Math.max(1, Math.min(MAX_STREAMS, Math.floor(kMax)));
    this.k = Math.max(1, Math.min(this.kMax, Math.floor(k0)));
    this.ceiling = ceiling;
    this.best = ceiling != null ? ceiling : 0;
  }
  setMax(kMax) {
    this.kMax = Math.max(1, Math.min(MAX_STREAMS, Math.floor(kMax)));
    if (this.k > this.kMax) {
      this.k = this.kMax;
    }
  }
  // Returns the new k
  onWindow(w) {
    const g = w.goodput;
    this.best = Math.max(this.best * BEST_DECAY_PER_WINDOW, g);
    const prev = this.prev;
    this.prev = g;
    this.sinceUp++;
    if (w.errors > 0 || w.throttled) {
      this.k = Math.max(1, Math.floor(this.k / 2));
      this.hold = 2;
      this.last = "none";
      this.low = 0;
      return this.k;
    }
    if (this.hold > 0) {
      this.hold--;
      this.last = "none";
      return this.k;
    }
    if (g <= 0) {
      return this.k;
    }
    if (this.last == "up") {
      this.last = "none";
      if (g >= prev * 1.05) {
        if (this.k < this.kMax && (this.ceiling === null || g < 0.95 * this.ceiling)) {
          this.up();
        }
      } else {
        this.k = Math.max(1, this.k - 1);
        this.hold = 5;
      }
      return this.k;
    }
    if (this.last == "down") {
      this.last = "none";
      if (g < prev * 0.97) {
        this.k = Math.min(this.kMax, this.k + 1);
      }
      return this.k;
    }
    if (this.sinceUp >= RE_PROBE_WINDOWS && this.k < this.kMax) {
      this.up();
      return this.k;
    }
    if (g < 0.6 * this.best && this.k > 1) {
      this.low++;
      if (this.low >= 3) {
        this.k--;
        this.last = "down";
        this.low = 0;
      }
    } else {
      this.low = 0;
    }
    return this.k;
  }
  up() {
    this.k++;
    this.last = "up";
    this.sinceUp = 0;
  }
}
class RangeMap {
  constructor() {
    this.iv = [];
  }
  // null when the data is not a valid range list for a file of this size
  static fromJSON(data, size) {
    if (!Array.isArray(data)) {
      return null;
    }
    const map = new RangeMap();
    for (const item of data) {
      if (!Array.isArray(item) || item.length != 2) {
        return null;
      }
      const a = item[0];
      const b = item[1];
      if (typeof a != "number" || typeof b != "number" || !Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b <= a || b > size) {
        return null;
      }
      map.add(a, b);
    }
    return map;
  }
  add(start, end) {
    if (end <= start) {
      return;
    }
    let s = start;
    let e = end;
    const out = [];
    let placed = false;
    for (const [a, b] of this.iv) {
      if (b < s) {
        out.push([a, b]);
      } else if (a > e) {
        if (!placed) {
          out.push([s, e]);
          placed = true;
        }
        out.push([a, b]);
      } else {
        s = Math.min(s, a);
        e = Math.max(e, b);
      }
    }
    if (!placed) {
      out.push([s, e]);
    }
    this.iv = out;
  }
  covered() {
    let sum = 0;
    for (const [a, b] of this.iv) {
      sum += b - a;
    }
    return sum;
  }
  isComplete(size) {
    var _a, _b;
    return size > 0 ? this.iv.length == 1 && ((_a = this.iv[0]) == null ? void 0 : _a[0]) === 0 && ((_b = this.iv[0]) == null ? void 0 : _b[1]) === size : false;
  }
  // The gaps in [0, size)
  missing(size) {
    const gaps = [];
    let pos = 0;
    for (const [a, b] of this.iv) {
      if (a > pos) {
        gaps.push([pos, a]);
      }
      pos = Math.max(pos, b);
    }
    if (pos < size) {
      gaps.push([pos, size]);
    }
    return gaps;
  }
  toJSON() {
    return this.iv.map(([a, b]) => [a, b]);
  }
}
class SpeedEwma {
  constructor(tauMs = 15e3, minSpanMs = 1500) {
    this.tauMs = tauMs;
    this.minSpanMs = minSpanMs;
    this.t0 = 0;
    this.b0 = 0;
    this.lastT = 0;
    this.lastBytes = 0;
    this.value = null;
    this.started = false;
  }
  reset(nowMs, bytes) {
    this.t0 = nowMs;
    this.b0 = bytes;
    this.lastT = nowMs;
    this.lastBytes = bytes;
    this.value = null;
    this.started = true;
  }
  // Feed the byte counter; returns the speed (bytes per second) or null while there is not enough data
  update(nowMs, bytes) {
    if (!this.started) {
      this.reset(nowMs, bytes);
      return null;
    }
    const dt = nowMs - this.lastT;
    if (dt <= 0) {
      return this.value;
    }
    if (bytes < this.lastBytes) {
      this.lastBytes = bytes;
      this.lastT = nowMs;
      return this.value;
    }
    const inst = (bytes - this.lastBytes) / (dt / 1e3);
    if (this.value === null) {
      if (nowMs - this.t0 >= this.minSpanMs) {
        this.value = (bytes - this.b0) / ((nowMs - this.t0) / 1e3);
      }
    } else {
      const alpha = 1 - Math.exp(-dt / this.tauMs);
      this.value += alpha * (inst - this.value);
    }
    this.lastBytes = bytes;
    this.lastT = nowMs;
    return this.value;
  }
  get speed() {
    return this.value;
  }
}
function etaOf(bytesLeft, speed, totalKnown) {
  if (!totalKnown || speed === null || speed < 1) {
    return null;
  }
  return bytesLeft <= 0 ? 0 : bytesLeft / speed;
}
function headerOf(headers, name) {
  var _a;
  const value = headers[name];
  return Array.isArray(value) ? (_a = value[0]) != null ? _a : "" : value != null ? value : "";
}
function parseContentRange(value) {
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value.trim());
  if (!m) {
    return null;
  }
  return { start: Number(m[1]), end: Number(m[2]), total: Number(m[3]) };
}
function isStrongEtag(etag) {
  return etag.length >= 3 && !etag.startsWith("W/") && etag.startsWith('"') && etag.endsWith('"');
}
class Http {
  constructor(key, timeoutMs = 3e4) {
    this.httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15e3 });
    this.httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15e3 });
    this.onHeaders = () => {
    };
    this.serverMax = null;
    this.key = key;
    this.timeoutMs = timeoutMs;
  }
  close() {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }
  // Resolves for any status; connection problems are SyncErrors
  get(url, headers = {}) {
    return new Promise((resolve, reject) => {
      const attempt = (retriesLeft) => {
        const secure = url.startsWith("https:");
        const lib = secure ? https : http;
        let response = null;
        const req = lib.get(url, {
          headers: { Authorization: `Bearer ${this.key}`, ...headers },
          agent: secure ? this.httpsAgent : this.httpAgent,
          timeout: this.timeoutMs
        }, (res) => {
          var _a;
          response = res;
          res.on("error", () => {
          });
          const max = Number(headerOf(res.headers, "x-max-streams"));
          if (Number.isInteger(max) && max >= 1) {
            this.serverMax = Math.min(max, MAX_STREAMS);
          }
          this.onHeaders(res.headers);
          resolve({ status: (_a = res.statusCode) != null ? _a : 0, headers: res.headers, res });
        });
        req.on("timeout", () => {
          const error = new SyncError("the phone app did not answer in time", true);
          if (response) {
            response.destroy(error);
          }
          req.destroy(error);
        });
        req.on("error", (error) => {
          if (!response && retriesLeft > 0 && req.reusedSocket && (error.code == "ECONNRESET" || error.code == "EPIPE")) {
            attempt(retriesLeft - 1);
            return;
          }
          reject(error instanceof SyncError ? error : new SyncError(`cannot reach the phone app: ${error.message}`, true));
        });
      };
      attempt(2);
    });
  }
  // A GET that must answer one of `accepted`; other statuses become SyncErrors (503 carries Retry-After)
  async getChecked(url, headers, accepted) {
    const resp = await this.get(url, headers);
    if (accepted.includes(resp.status)) {
      return resp;
    }
    resp.res.resume();
    let error;
    if (resp.status === 401) {
      error = new SyncError("the phone app rejected the key", false);
    } else {
      error = new SyncError(`the phone app answered ${resp.status}`, resp.status >= 500);
    }
    error.status = resp.status;
    const retryAfter = Number(headerOf(resp.headers, "retry-after"));
    error.retryAfterMs = Number.isFinite(retryAfter) && retryAfter >= 0 ? Math.min(30, retryAfter) * 1e3 : 2e3;
    throw error;
  }
  async getText(url) {
    const resp = await this.getChecked(url, {}, [200]);
    return new Promise((resolve, reject) => {
      let body = "";
      resp.res.setEncoding("utf8");
      resp.res.on("data", (chunk) => {
        body += chunk;
      });
      resp.res.on("end", () => resolve(body));
      resp.res.on("error", (error) => reject(toSyncError(error)));
      resp.res.on("aborted", () => reject(new SyncError("connection lost while reading the answer", true)));
    });
  }
}
function cleanStaleParts(dir, nowMs = Date.now(), maxAgeMs = PART_MAX_AGE_MS) {
  const walk = (current) => {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    const names = new Set(entries.map((e) => e.name));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (entry.name.endsWith(".part")) {
        const metaName = entry.name + RANGES_SUFFIX;
        let keep = false;
        if (names.has(metaName) && entry.isFile()) {
          try {
            const age = nowMs - fs.statSync(full).mtimeMs;
            const meta = JSON.parse(fs.readFileSync(path.join(current, metaName), "utf8"));
            keep = age <= maxAgeMs && typeof meta == "object" && meta !== null && "done" in meta;
          } catch (e) {
            keep = false;
          }
        }
        if (!keep) {
          fs.unlinkSync(full);
          if (names.has(metaName)) {
            try {
              fs.unlinkSync(path.join(current, metaName));
            } catch (e) {
            }
          }
        }
      } else if (entry.name.endsWith(".part" + RANGES_SUFFIX) && !names.has(entry.name.slice(0, -RANGES_SUFFIX.length))) {
        fs.unlinkSync(full);
      }
    }
  };
  walk(dir);
}
const diskCache = /* @__PURE__ */ new Map();
async function diskProbe(dir, bytes = 32 * MiB, nowMs = Date.now()) {
  const cached = diskCache.get(dir);
  if (cached && nowMs - cached.at < 24 * 3600 * 1e3) {
    return cached.rate;
  }
  const file = path.join(dir, `.cyp-speedtest-${process.pid}-${nowMs}`);
  let fh = null;
  try {
    fh = await fs.promises.open(file, "wx", 384);
    const block = crypto.randomBytes(MiB);
    const started = process.hrtime.bigint();
    for (let written = 0; written < bytes; written += MiB) {
      await fh.write(block, 0, MiB, written);
    }
    await fh.sync();
    const seconds = Number(process.hrtime.bigint() - started) / 1e9;
    const rate = bytes / Math.max(seconds, 1e-3);
    diskCache.set(dir, { at: nowMs, rate });
    return rate;
  } catch (e) {
    return null;
  } finally {
    if (fh) {
      try {
        await fh.close();
      } catch (e) {
      }
    }
    try {
      fs.unlinkSync(file);
    } catch (e) {
    }
  }
}
class TransferEngine {
  // The caller owns the Http object (and closes it): it is also used for the file list
  constructor(baseUrl, http2, hooks, opts) {
    this.tasks = [];
    this.k = 1;
    this.ctrl = null;
    this.serverRanges = null;
    this.activeUnits = 0;
    this.finishers = 0;
    this.aborted = false;
    this.fatal = null;
    this.winBytes = 0;
    this.winErrors = 0;
    this.winThrottled = false;
    this.totalBytes = 0;
    this.ceiling = 0;
    this.limit = "";
    this.bufPool = [];
    this.finish = null;
    this.finished = false;
    this.stoppedSeen = false;
    this.lastTick = 0;
    var _a, _b, _c, _d, _e, _f, _g, _h, _i;
    this.listUrl = baseUrl;
    this.hooks = hooks;
    this.opts = opts;
    this.http = http2;
    this.http.onHeaders = () => this.observe();
    this.rangeThreshold = (_a = opts.rangeThreshold) != null ? _a : RANGE_THRESHOLD;
    this.segmentMin = (_b = opts.segmentMin) != null ? _b : SEGMENT_MIN;
    this.segmentMax = (_c = opts.segmentMax) != null ? _c : SEGMENT_MAX;
    this.stealMin = (_d = opts.stealMin) != null ? _d : STEAL_MIN;
    this.bufferBytes = (_e = opts.bufferBytes) != null ? _e : BUFFER_BYTES;
    this.persistBytes = (_f = opts.persistBytes) != null ? _f : PERSIST_BYTES;
    this.persistMs = (_g = opts.persistMs) != null ? _g : PERSIST_MS;
    this.windowMs = (_h = opts.windowMs) != null ? _h : WINDOW_MS;
    this.retryBaseMs = (_i = opts.retryBaseMs) != null ? _i : 500;
  }
  // What the server said about its stream budget (X-Max-Streams), seen on any answer
  observe() {
    var _a;
    (_a = this.ctrl) == null ? void 0 : _a.setMax(this.kMaxNow());
  }
  kMaxNow() {
    var _a;
    const user = this.opts.maxStreams > 0 ? Math.min(MAX_STREAMS, Math.floor(this.opts.maxStreams)) : MAX_STREAMS;
    return Math.max(1, Math.min(user, (_a = this.http.serverMax) != null ? _a : LEGACY_MAX_STREAMS));
  }
  get streams() {
    return this.k;
  }
  quitting() {
    if (this.opts.isStopped()) {
      this.stoppedSeen = true;
    }
    return this.aborted || this.stoppedSeen;
  }
  quitCheck() {
    if (this.quitting()) {
      throw stoppedError();
    }
  }
  async sleep(ms) {
    let left = ms;
    while (left > 0 && !this.quitting()) {
      const step = Math.min(left, 100);
      await new Promise((resolve) => setTimeout(resolve, step));
      left -= step;
    }
    this.quitCheck();
  }
  acquire() {
    var _a;
    return (_a = this.bufPool.pop()) != null ? _a : Buffer.allocUnsafe(this.bufferBytes);
  }
  release(buf) {
    if (this.bufPool.length < MAX_STREAMS * 2) {
      this.bufPool.push(buf);
    }
  }
  account(n) {
    this.winBytes += n;
    this.totalBytes += n;
    this.hooks.onBytes(n);
  }
  // A GET that waits out 503 answers (they count against the controller, not against the retries)
  async open(url, headers, accepted) {
    let waited = 0;
    for (; ; ) {
      this.quitCheck();
      try {
        return await this.http.getChecked(url, headers, accepted);
      } catch (error) {
        if (!(error instanceof SyncError) || error.status !== 503) {
          throw error;
        }
        this.winThrottled = true;
        const wait = Math.max(this.retryBaseMs, Math.min(error.retryAfterMs, this.retryBaseMs * 20));
        waited += wait;
        if (waited > this.retryBaseMs * MAX_BUSY_WAIT_FACTOR) {
          throw error;
        }
        await this.sleep(wait);
      }
    }
  }
  // -- probe ----------------------------------------------------------------------------------------------------
  async probeStream(mb, ms) {
    const resp = await this.http.getChecked(`${this.listUrl}/api/probe?mb=${mb}`, {}, [200]);
    let bytes = 0;
    let first = 0;
    let last = 0;
    const deadline = Date.now() + ms;
    try {
      for await (const chunk of resp.res) {
        const now = Date.now();
        if (!first) {
          first = now;
        }
        bytes += chunk.length;
        last = now;
        if (now >= deadline || this.quitting()) {
          resp.res.destroy();
          break;
        }
      }
    } catch (e) {
      if (bytes === 0) {
        throw toSyncError(e);
      }
    }
    return { bytes, first, last };
  }
  // Aggregate rate of n parallel probe streams, from the first byte to the last byte over all of them
  async probeParallel(n, mb, ms) {
    const results = await Promise.all(Array.from({ length: n }, () => this.probeStream(mb, ms)));
    let bytes = 0;
    let first = Infinity;
    let last = 0;
    for (const r of results) {
      bytes += r.bytes;
      if (r.first) {
        first = Math.min(first, r.first);
      }
      last = Math.max(last, r.last);
    }
    if (!isFinite(first) || bytes === 0) {
      return 0;
    }
    return bytes / (Math.max(last - first, 1) / 1e3);
  }
  // null: the server has no probe (old app): the controller starts without a ceiling
  async measure() {
    var _a, _b, _c;
    const ms = (_a = this.opts.probeMs) != null ? _a : 2e3;
    try {
      await this.probeStream(1, ms);
      const rates = [];
      const r1 = await this.probeParallel(1, 32, ms);
      rates.push([1, r1]);
      let prev = r1;
      for (const n of [2, 4, 8]) {
        if (n > this.kMaxNow() || this.quitting()) {
          break;
        }
        const r = await this.probeParallel(n, 64, ms);
        rates.push([n, r]);
        if (r < prev * 1.05) {
          break;
        }
        prev = r;
      }
      const cNet = Math.max(...rates.map(([, r]) => r));
      if (cNet <= 0) {
        return null;
      }
      const k0 = (_c = (_b = rates.find(([, r]) => r >= 0.95 * cNet)) == null ? void 0 : _b[0]) != null ? _c : 1;
      return { rates, cNet, k0 };
    } catch (error) {
      if (error instanceof SyncError && error.status === 401) {
        throw error;
      }
      this.opts.log(`probe: not available (${errorMessage(error)})`);
      return null;
    }
  }
  // -- planning -------------------------------------------------------------------------------------------------
  newTask(file) {
    return {
      file,
      status: "todo",
      mode: "whole",
      wholeClaimed: false,
      pilotClaimed: false,
      ranges: new RangeMap(),
      etag: "",
      fh: null,
      segs: [],
      active: 0,
      dead: false,
      fallback: false,
      fellBack: false,
      deadReason: null,
      started: false,
      counted: 0,
      sinceMeta: 0,
      lastMeta: Date.now(),
      persisting: null,
      opening: null,
      finishing: false,
      resume: null
    };
  }
  metaPath(task) {
    return task.file.part + RANGES_SUFFIX;
  }
  discard(task) {
    for (const f of [task.file.part, this.metaPath(task)]) {
      try {
        fs.unlinkSync(f);
      } catch (e) {
      }
    }
  }
  // A .part with a valid range map of the same file can be continued. Returns the bytes already there.
  loadResume(task) {
    const file = task.file;
    try {
      const lst = fs.lstatSync(file.part);
      const meta = JSON.parse(fs.readFileSync(this.metaPath(task), "utf8"));
      if (!lst.isFile() || lst.size !== file.size || typeof meta != "object" || meta === null) {
        throw new Error("no match");
      }
      const m = meta;
      const ranges = RangeMap.fromJSON(m["done"], file.size);
      const etag = m["etag"];
      if (m["version"] !== 1 || m["size"] !== file.size || typeof etag != "string" || !isStrongEtag(etag) || !ranges) {
        throw new Error("no match");
      }
      if (file.sha256 && m["sha256"] && m["sha256"] !== file.sha256) {
        throw new Error("changed");
      }
      task.resume = { ranges, etag };
      return ranges.covered();
    } catch (e) {
      this.discard(task);
      return 0;
    }
  }
  segmentSize(size, k) {
    const align = Math.min(MiB, this.segmentMin);
    const raw = Math.min(this.segmentMax, Math.max(this.segmentMin, size / (4 * Math.max(1, k))));
    return Math.max(align, Math.round(raw / align) * align);
  }
  planSegments(task) {
    const size = task.file.size;
    const s = this.segmentSize(size, Math.max(2, this.k));
    for (const [a, b] of task.ranges.missing(size)) {
      for (let start = a; start < b; start += s) {
        const end = Math.min(b, start + s);
        task.segs.push({ start, end, pos: start, received: start, claimed: false });
      }
    }
  }
  // -- run ------------------------------------------------------------------------------------------------------
  async run(files, alreadyDone) {
    var _a, _b;
    const started = Date.now();
    this.tasks = files.map((f) => this.newTask(f));
    let planBytes = 0;
    let resumed = 0;
    for (const t of this.tasks) {
      planBytes += Math.max(0, t.file.size);
      if (t.file.size >= this.rangeThreshold) {
        const got = this.loadResume(t);
        if (t.resume) {
          t.mode = "ranged";
          t.ranges = t.resume.ranges;
          t.etag = t.resume.etag;
          resumed += got;
        } else {
          t.mode = "pilot";
        }
      }
    }
    if (resumed > 0) {
      this.hooks.onBytes(resumed);
      alreadyDone == null ? void 0 : alreadyDone(resumed);
      this.opts.log(`transfer: resuming ${Math.round(resumed / MiB)} MiB from earlier .part files`);
    }
    const wantProbe = (_a = this.opts.probe) != null ? _a : planBytes - resumed > PROBE_MIN_BYTES || files.length > PROBE_MIN_FILES;
    let ceiling = null;
    let k0 = (_b = this.opts.initialStreams) != null ? _b : 0;
    if (wantProbe && !this.quitting()) {
      this.hooks.onPhase("probing");
      const m = await this.measure();
      if (m) {
        ceiling = m.cNet;
        this.limit = "network";
        const disk = this.opts.probeDir ? await diskProbe(this.opts.probeDir) : null;
        if (disk !== null && disk < ceiling) {
          ceiling = disk;
          this.limit = "disk";
        }
        this.opts.log(`probe: ${m.rates.map(([n, r]) => `${n}x ${(r / MiB).toFixed(1)}`).join(", ")} MiB/s, disk ${disk === null ? "?" : (disk / MiB).toFixed(1)} MiB/s, ceiling ${(ceiling / MiB).toFixed(1)} MiB/s (${this.limit})`);
        if (!this.opts.initialStreams) {
          k0 = m.k0;
          if (disk !== null && disk < m.cNet) {
            k0 = Math.min(k0, 2);
          }
        }
      }
    }
    const kMax = this.kMaxNow();
    if (!k0) {
      k0 = this.http.serverMax === null ? 2 : Math.min(4, kMax);
    }
    this.ctrl = new Controller(k0, kMax, ceiling);
    this.k = this.ctrl.k;
    if (ceiling !== null) {
      this.ceiling = ceiling;
      this.hooks.onCeiling(ceiling, this.limit);
    }
    this.hooks.onStreams(this.k, this.ctrl.kMax);
    this.hooks.onPhase("copying");
    this.lastTick = Date.now();
    const timer = setInterval(() => this.tick(), this.windowMs);
    try {
      await new Promise((resolve) => {
        this.finish = resolve;
        for (const t of this.tasks) {
          if (t.mode == "ranged" && t.ranges.isComplete(t.file.size)) {
            this.startFinisher(t, true);
          } else if (t.mode == "ranged") {
            this.planSegments(t);
          }
        }
        this.pump();
      });
    } finally {
      clearInterval(timer);
      await this.closeAll();
    }
    const seconds = (Date.now() - started) / 1e3;
    if (this.totalBytes > 0 && !this.fatal) {
      const rate = this.totalBytes / Math.max(seconds, 1e-3);
      const eff = this.ceiling > 0 ? `, ${Math.round(100 * rate / this.ceiling)} % of the measured ceiling` : "";
      this.opts.log(`transfer: ${(this.totalBytes / MiB).toFixed(1)} MiB in ${seconds.toFixed(1)} s = ${(rate / MiB).toFixed(1)} MiB/s with up to ${this.k} streams${eff}`);
    }
    return { stopped: (this.stoppedSeen || this.opts.isStopped()) && !this.fatal, error: this.fatal, bytes: this.totalBytes, seconds };
  }
  // One controller window: the goodput of the window decides the number of streams
  tick() {
    const ctrl = this.ctrl;
    if (!ctrl || this.finished) {
      return;
    }
    const now = Date.now();
    const elapsedMs = now - this.lastTick;
    this.lastTick = now;
    const bytes = this.winBytes;
    const errors = this.winErrors;
    const throttled = this.winThrottled;
    this.winBytes = 0;
    this.winErrors = 0;
    this.winThrottled = false;
    if (this.activeUnits === 0 && bytes === 0) {
      return;
    }
    const g = bytes / (Math.max(elapsedMs, 1) / 1e3);
    ctrl.setMax(this.kMaxNow());
    const before = this.k;
    this.k = ctrl.onWindow({ goodput: g, errors, throttled });
    if (g > this.ceiling) {
      this.ceiling = g;
      this.hooks.onCeiling(g, this.limit);
    }
    if (this.k !== before) {
      this.opts.log(`transfer: ${(g / MiB).toFixed(1)} MiB/s, streams ${before} -> ${this.k}${throttled ? " (server busy)" : errors ? " (errors)" : ""}`);
    }
    this.hooks.onStreams(this.k, ctrl.kMax);
    if (this.k > before) {
      this.pump();
    }
  }
  pump() {
    if (this.finished) {
      return;
    }
    while (!this.quitting() && this.activeUnits < this.k) {
      const unit = this.claim();
      if (!unit) {
        break;
      }
      this.activeUnits++;
      this.reportActive();
      void this.exec(unit);
    }
    this.checkDone();
  }
  checkDone() {
    var _a;
    if (this.finished || this.activeUnits > 0 || this.finishers > 0) {
      return;
    }
    if (!this.quitting()) {
      const pending = this.tasks.filter((t) => t.status != "done" && t.status != "failed");
      if (pending.length > 0 && this.claimPeek()) {
        return;
      }
      for (const t of pending) {
        t.status = "failed";
        this.hooks.onFileFailed(t.file, new SyncError("the transfer could not continue", false));
      }
    }
    this.finished = true;
    (_a = this.finish) == null ? void 0 : _a.call(this);
  }
  claimPeek() {
    for (const t of this.tasks) {
      if (t.status == "done" || t.status == "failed") {
        continue;
      }
      if (t.mode == "whole" && !t.wholeClaimed) {
        return true;
      }
      if (t.mode == "pilot" && !t.pilotClaimed && !t.dead) {
        return true;
      }
      if (t.mode == "ranged" && !t.dead && t.segs.some((s) => !s.claimed)) {
        return true;
      }
    }
    return false;
  }
  reportActive() {
    const names = this.tasks.filter((t) => t.status == "running" && (t.active > 0 || t.mode == "whole" && t.wholeClaimed)).map((t) => t.file.name);
    this.hooks.onActive(names.slice(0, MAX_STREAMS));
  }
  // The next piece of work, in file order: a whole small file, the pilot request of a big file, a segment, or half of
  // the biggest segment still running ("work stealing", so the last file does not end on one slow stream)
  claim() {
    for (const t of this.tasks) {
      if (t.status == "done" || t.status == "failed") {
        continue;
      }
      if (t.mode == "whole") {
        if (t.wholeClaimed) {
          continue;
        }
        t.wholeClaimed = true;
        t.status = "running";
        return { kind: "whole", task: t };
      }
      if (t.dead) {
        continue;
      }
      if (t.mode == "pilot") {
        if (t.pilotClaimed) {
          continue;
        }
        t.pilotClaimed = true;
        t.status = "running";
        t.active++;
        return { kind: "pilot", task: t };
      }
      const free = t.segs.find((s) => !s.claimed);
      if (free) {
        free.claimed = true;
        t.status = "running";
        t.active++;
        return { kind: "seg", task: t, seg: free };
      }
      let victim = null;
      for (const s of t.segs) {
        if (s.claimed && s.end - s.received >= 2 * this.stealMin && (!victim || s.end - s.received > victim.end - victim.received)) {
          victim = s;
        }
      }
      if (victim) {
        const align = Math.min(MiB, this.segmentMin);
        const rest = victim.end - victim.received;
        const mid = victim.received + Math.floor(rest / 2 / align) * align;
        if (mid > victim.received && mid < victim.end) {
          const stolen = { start: mid, end: victim.end, pos: mid, received: mid, claimed: true };
          victim.end = mid;
          t.segs.push(stolen);
          t.active++;
          return { kind: "seg", task: t, seg: stolen };
        }
      }
    }
    return null;
  }
  async exec(unit) {
    const t = unit.task;
    try {
      if (!t.started) {
        t.started = true;
        this.hook(() => this.hooks.beforeFile(t.file));
      }
      if (unit.kind == "whole") {
        await this.runWhole(t);
      } else if (unit.kind == "pilot") {
        await this.runPilot(t);
      } else {
        await this.runSegment(t, unit.seg);
      }
    } catch (error) {
      this.failUnit(unit, error);
    } finally {
      if (unit.kind != "whole") {
        t.active--;
        await this.afterRangedUnit(t);
      }
      this.activeUnits--;
      this.reportActive();
      this.pump();
    }
  }
  // A hook of the caller failed (symlink check, rename): that file fails with the message of the error
  hook(fn) {
    try {
      return fn();
    } catch (error) {
      throw error instanceof SyncError ? error : new SyncError(errorMessage(error), false);
    }
  }
  // A unit failed: decide whether the file fails, the run is aborted, or a ranged file falls back to one stream
  failUnit(unit, error) {
    const t = unit.task;
    if (error instanceof TaskDead) {
      return;
    }
    const err = toSyncError(error);
    if (err.stopped) {
      return;
    }
    this.winErrors++;
    if (unit.kind == "whole") {
      t.counted = 0;
      if (err.retryable) {
        this.abort(err);
      } else {
        this.failTask(t, err);
      }
      return;
    }
    t.dead = true;
    if (err.restart && !t.fellBack) {
      t.fallback = true;
      return;
    }
    if (err.retryable) {
      this.abort(err);
      return;
    }
    t.deadReason = err;
  }
  abort(error) {
    var _a;
    (_a = this.fatal) != null ? _a : this.fatal = error;
    this.aborted = true;
  }
  failTask(t, error) {
    t.status = "failed";
    this.hooks.onFileFailed(t.file, error);
  }
  // When the last unit of a ranged file ends: finish it, fall back, fail it, or just persist it (stop / abort)
  async afterRangedUnit(t) {
    if (t.active > 0 || t.status == "done" || t.status == "failed") {
      return;
    }
    if (t.fallback) {
      this.hooks.onBytes(-t.ranges.covered());
      await this.closeFh(t);
      this.discard(t);
      t.ranges = new RangeMap();
      t.segs = [];
      t.etag = "";
      t.mode = "whole";
      t.wholeClaimed = false;
      t.dead = false;
      t.fallback = false;
      t.fellBack = true;
      this.opts.log(`transfer: ${t.file.name}: ranges not usable, copying as one stream`);
      return;
    }
    if (t.deadReason) {
      this.hooks.onBytes(-t.ranges.covered());
      await this.closeFh(t);
      this.discard(t);
      this.failTask(t, t.deadReason);
      return;
    }
    if (t.dead || this.quitting()) {
      await this.persist(t, true);
      await this.closeFh(t);
      return;
    }
    if (t.mode == "ranged" && t.ranges.isComplete(t.file.size)) {
      this.startFinisher(t, false);
    }
  }
  startFinisher(t, resumedComplete) {
    if (t.finishing) {
      return;
    }
    t.finishing = true;
    this.finishers++;
    t.status = "running";
    void this.finalizeRanged(t, resumedComplete).finally(() => {
      this.finishers--;
      this.pump();
    });
  }
  async finalizeRanged(t, fromResume) {
    try {
      if (fromResume) {
        t.started = true;
        this.hook(() => this.hooks.beforeFile(t.file));
      }
      if (!t.fh) {
        t.fh = await fs.promises.open(t.file.part, "r+");
      }
      if (t.file.sha256) {
        await this.verifyHash(t);
      }
      await t.fh.sync();
      await this.closeFh(t);
      t.status = "done";
      try {
        fs.unlinkSync(this.metaPath(t));
      } catch (e) {
      }
      this.hook(() => this.hooks.onFileDone(t.file));
    } catch (error) {
      const err = toSyncError(error);
      await this.closeFh(t);
      this.hooks.onBytes(-t.ranges.covered());
      this.discard(t);
      this.failTask(t, err);
    }
  }
  async verifyHash(t) {
    var _a;
    const fh = t.fh;
    if (!fh) {
      return;
    }
    const hash = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(MiB);
    for (let pos = 0; pos < t.file.size; ) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(MiB, t.file.size - pos), pos);
      if (bytesRead <= 0) {
        break;
      }
      hash.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    if (hash.digest("hex") !== ((_a = t.file.sha256) == null ? void 0 : _a.toLowerCase())) {
      throw new SyncError(`checksum mismatch for ${t.file.name}`, false);
    }
  }
  async closeFh(t) {
    if (t.persisting) {
      try {
        await t.persisting;
      } catch (e) {
      }
    }
    const fh = t.fh;
    t.fh = null;
    if (fh) {
      try {
        await fh.close();
      } catch (e) {
      }
    }
  }
  async closeAll() {
    for (const t of this.tasks) {
      if (t.fh) {
        if (t.mode == "ranged" && t.status != "done" && t.status != "failed") {
          await this.persist(t, true);
        }
        await this.closeFh(t);
      }
    }
  }
  // Writes the done ranges, but only those whose bytes were on disk before the sync (fdatasync first, then the map)
  async persist(t, force) {
    if (!t.fh || t.mode != "ranged" || !t.etag) {
      return;
    }
    if (t.persisting) {
      await t.persisting;
      if (!force) {
        return;
      }
    }
    const fh = t.fh;
    const done = t.ranges.toJSON();
    t.sinceMeta = 0;
    t.lastMeta = Date.now();
    const job = (async () => {
      try {
        await fh.datasync();
      } catch (e) {
      }
      (0, import_fs_safe.writeFileAtomic)(this.metaPath(t), JSON.stringify({
        version: 1,
        name: t.file.name,
        size: t.file.size,
        etag: t.etag,
        sha256: t.file.sha256,
        done
      }), 384);
    })();
    t.persisting = job;
    try {
      await job;
    } catch (e) {
    } finally {
      if (t.persisting === job) {
        t.persisting = null;
      }
    }
  }
  maybePersist(t) {
    if (t.persisting) {
      return;
    }
    if (t.sinceMeta >= this.persistBytes || Date.now() - t.lastMeta >= this.persistMs) {
      void this.persist(t, false);
    }
  }
  // -- writing --------------------------------------------------------------------------------------------------
  async writeAt(fh, buf, n, position) {
    let off = 0;
    while (off < n) {
      const { bytesWritten } = await fh.write(buf, off, n - off, position + off);
      if (bytesWritten <= 0) {
        throw new Error("zero-length write");
      }
      off += bytesWritten;
    }
  }
  // A fresh .part (an old leftover or a symlink is removed first; the file itself is created exclusively)
  async openFresh(part) {
    try {
      fs.unlinkSync(part);
    } catch (e) {
    }
    return fs.promises.open(part, "wx+", 420);
  }
  // -- whole file: one GET, one stream ---------------------------------------------------------------------------
  async runWhole(t, first) {
    const file = t.file;
    let pending = first;
    for (let attempt = 0; ; attempt++) {
      this.quitCheck();
      let fh = null;
      try {
        const resp = pending != null ? pending : await this.open(file.url, {}, [200]);
        pending = void 0;
        t.counted = 0;
        fh = await this.openFresh(file.part);
        await this.streamWhole(t, fh, resp);
        await fh.close();
        fh = null;
        t.status = "done";
        this.hook(() => this.hooks.onFileDone(file));
        return;
      } catch (error) {
        this.hooks.onBytes(-t.counted);
        t.counted = 0;
        if (fh) {
          try {
            await fh.close();
          } catch (e) {
          }
        }
        try {
          fs.unlinkSync(file.part);
        } catch (e) {
        }
        const err = toSyncError(error);
        if (err.stopped || !err.retryable || attempt >= MAX_RETRIES) {
          throw err;
        }
        this.winErrors++;
        this.opts.log(`transfer: ${file.name}: ${err.message}, retrying`);
        await this.sleep(this.retryBaseMs * Math.pow(2, attempt));
      }
    }
  }
  async streamWhole(t, fh, resp) {
    var _a;
    const file = t.file;
    const hash = file.sha256 ? crypto.createHash("sha256") : null;
    const buf = this.acquire();
    let fill = 0;
    let pos = 0;
    try {
      for await (const raw of resp.res) {
        this.quitCheck();
        const chunk = raw;
        hash == null ? void 0 : hash.update(chunk);
        for (let off = 0; off < chunk.length; ) {
          const n = Math.min(chunk.length - off, buf.length - fill);
          chunk.copy(buf, fill, off, off + n);
          fill += n;
          off += n;
          if (fill === buf.length) {
            await this.flushWhole(t, fh, buf, fill, pos);
            pos += fill;
            fill = 0;
          }
        }
      }
      if (fill > 0) {
        await this.flushWhole(t, fh, buf, fill, pos);
        pos += fill;
        fill = 0;
      }
    } finally {
      this.release(buf);
    }
    if (file.size > 0 && pos !== file.size) {
      throw new SyncError(`size mismatch for ${file.name}`, false);
    }
    if (hash && hash.digest("hex") !== ((_a = file.sha256) == null ? void 0 : _a.toLowerCase())) {
      throw new SyncError(`checksum mismatch for ${file.name}`, false);
    }
  }
  async flushWhole(t, fh, buf, n, pos) {
    await this.writeAt(fh, buf, n, pos);
    t.counted += n;
    this.account(n);
  }
  // -- big file: the first request decides whether ranges work -----------------------------------------------------
  async runPilot(t) {
    const file = t.file;
    this.quitCheck();
    if (this.serverRanges === false) {
      t.mode = "whole";
      t.wholeClaimed = true;
      await this.runWhole(t);
      return;
    }
    const size = file.size;
    const s0 = Math.min(size, this.segmentSize(size, Math.max(2, this.k)));
    const resp = await this.openRetry(file.url, { Range: `bytes=0-${s0 - 1}` }, [200, 206]);
    const cr = parseContentRange(headerOf(resp.headers, "content-range"));
    const etag = headerOf(resp.headers, "etag");
    if (resp.status === 200 || !cr) {
      t.mode = "whole";
      if (resp.status === 200) {
        this.serverRanges = false;
        t.wholeClaimed = true;
        await this.runWhole(t, resp);
      } else {
        resp.res.destroy();
      }
      return;
    }
    if (cr.start !== 0 || cr.total !== size || cr.end !== s0 - 1) {
      resp.res.destroy();
      throw restartError(`${file.name}: unexpected Content-Range`);
    }
    if (!isStrongEtag(etag)) {
      resp.res.destroy();
      t.mode = "whole";
      return;
    }
    let fh = null;
    try {
      fh = await this.openFresh(file.part);
      await fh.truncate(size);
    } catch (error) {
      resp.res.destroy();
      if (fh) {
        try {
          await fh.close();
        } catch (e) {
        }
      }
      try {
        fs.unlinkSync(file.part);
      } catch (e) {
      }
      throw error;
    }
    this.serverRanges = true;
    t.fh = fh;
    t.etag = etag;
    t.mode = "ranged";
    const seg0 = { start: 0, end: s0, pos: 0, received: 0, claimed: true };
    t.segs.push(seg0);
    this.planRest(t, s0);
    this.pump();
    try {
      await this.streamSegment(t, seg0, resp);
    } catch (error) {
      const err = toSyncError(error);
      if (error instanceof TaskDead || err.stopped || !err.retryable) {
        throw error;
      }
      this.winErrors++;
      await this.sleep(this.retryBaseMs);
    }
    await this.runSegment(t, seg0);
  }
  planRest(t, from) {
    const size = t.file.size;
    const s = this.segmentSize(size, Math.max(2, this.k));
    for (let start = from; start < size; start += s) {
      t.segs.push({ start, end: Math.min(size, start + s), pos: start, received: start, claimed: false });
    }
  }
  // open() with the usual retries for connection problems (the file transfers retry as a whole)
  async openRetry(url, headers, accepted) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.open(url, headers, accepted);
      } catch (error) {
        const err = toSyncError(error);
        if (err.stopped || !err.retryable || attempt >= MAX_RETRIES) {
          throw err;
        }
        this.winErrors++;
        await this.sleep(this.retryBaseMs * Math.pow(2, attempt));
      }
    }
  }
  // A segment, with retries; what is already written stays (the next try asks only for the rest)
  async runSegment(t, seg) {
    for (let attempt = 0; ; attempt++) {
      this.quitCheck();
      if (t.dead) {
        throw new TaskDead();
      }
      if (seg.pos >= seg.end) {
        this.dropSeg(t, seg);
        return;
      }
      await this.ensureOpen(t);
      try {
        await this.streamSegment(t, seg);
        this.dropSeg(t, seg);
        return;
      } catch (error) {
        if (error instanceof TaskDead) {
          throw error;
        }
        const err = toSyncError(error);
        if (err.status === 416 || err.status === 412) {
          throw restartError(`${t.file.name}: the server refused the range`);
        }
        if (err.stopped || !err.retryable || attempt >= MAX_RETRIES) {
          throw err;
        }
        this.winErrors++;
        this.opts.log(`transfer: ${t.file.name} [${seg.pos}-${seg.end}]: ${err.message}, retrying`);
        await this.sleep(this.retryBaseMs * Math.pow(2, attempt));
      }
    }
  }
  // A resumed file: the .part is opened by the first segment that needs it
  async ensureOpen(t) {
    var _a;
    if (t.fh) {
      return;
    }
    (_a = t.opening) != null ? _a : t.opening = (async () => {
      t.fh = await fs.promises.open(t.file.part, "r+");
    })();
    await t.opening;
  }
  dropSeg(t, seg) {
    const i = t.segs.indexOf(seg);
    if (i >= 0) {
      t.segs.splice(i, 1);
    }
  }
  async streamSegment(t, seg, first) {
    const fh = t.fh;
    if (!fh) {
      throw new TaskDead();
    }
    let resp = first;
    if (!resp) {
      seg.received = seg.pos;
      const headers = { Range: `bytes=${seg.pos}-${seg.end - 1}` };
      if (t.etag) {
        headers["If-Range"] = t.etag;
      }
      resp = await this.open(t.file.url, headers, [200, 206]);
      if (resp.status !== 206) {
        resp.res.destroy();
        throw restartError(`${t.file.name}: the server ignored the range request`);
      }
      const cr = parseContentRange(headerOf(resp.headers, "content-range"));
      const etag = headerOf(resp.headers, "etag");
      if (!cr || cr.start !== seg.pos || cr.total !== t.file.size || etag && etag !== t.etag) {
        resp.res.destroy();
        throw restartError(`${t.file.name}: the file changed or the range answer is wrong`);
      }
    }
    const buf = this.acquire();
    let fill = 0;
    try {
      for await (const raw of resp.res) {
        this.quitCheck();
        if (t.dead) {
          throw new TaskDead();
        }
        const chunk = raw;
        for (let off = 0; off < chunk.length; ) {
          const room = seg.end - seg.received;
          if (room <= 0) {
            break;
          }
          const n = Math.min(chunk.length - off, room, buf.length - fill);
          chunk.copy(buf, fill, off, off + n);
          fill += n;
          off += n;
          seg.received += n;
          if (fill === buf.length) {
            await this.flushSeg(t, fh, seg, buf, fill);
            fill = 0;
          }
        }
        if (seg.received >= seg.end) {
          break;
        }
      }
      if (fill > 0) {
        await this.flushSeg(t, fh, seg, buf, fill);
        fill = 0;
      }
    } finally {
      this.release(buf);
    }
    if (seg.pos < seg.end) {
      throw new SyncError("connection lost: the answer ended early", true);
    }
  }
  async flushSeg(t, fh, seg, buf, n) {
    await this.writeAt(fh, buf, n, seg.pos);
    t.ranges.add(seg.pos, seg.pos + n);
    seg.pos += n;
    t.sinceMeta += n;
    this.account(n);
    this.maybePersist(t);
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  Controller,
  Http,
  MAX_STREAMS,
  MiB,
  RANGES_SUFFIX,
  RangeMap,
  SpeedEwma,
  SyncError,
  TransferEngine,
  cleanStaleParts,
  diskProbe,
  etaOf,
  parseContentRange
});
