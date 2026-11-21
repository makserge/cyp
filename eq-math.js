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
var eq_math_exports = {};
__export(eq_math_exports, {
  BALANCE_LIMIT: () => BALANCE_LIMIT,
  BALANCE_MAX_DB: () => BALANCE_MAX_DB,
  BANDS: () => BANDS,
  CLIP_RISK_DB: () => CLIP_RISK_DB,
  DB_LIMIT: () => DB_LIMIT,
  DEFAULT_SCALE: () => DEFAULT_SCALE,
  NEUTRAL_PERCENT: () => NEUTRAL_PERCENT,
  PLUGIN_MAX_DB: () => PLUGIN_MAX_DB,
  PLUGIN_MIN_DB: () => PLUGIN_MIN_DB,
  PRESETS: () => PRESETS,
  bandValues: () => bandValues,
  clamp: () => clamp,
  clippingRisk: () => clippingRisk,
  dbToPercent: () => dbToPercent,
  flatSettings: () => flatSettings,
  percentToDb: () => percentToDb,
  pluginRangeDb: () => pluginRangeDb,
  presetName: () => presetName,
  scaleFromEnv: () => scaleFromEnv,
  validateEq: () => validateEq
});
module.exports = __toCommonJS(eq_math_exports);
const BANDS = [
  { control: "00. 31 Hz", label: "31" },
  { control: "01. 63 Hz", label: "63" },
  { control: "02. 125 Hz", label: "125" },
  { control: "03. 250 Hz", label: "250" },
  { control: "04. 500 Hz", label: "500" },
  { control: "05. 1 kHz", label: "1k" },
  { control: "06. 2 kHz", label: "2k" },
  { control: "07. 4 kHz", label: "4k" },
  { control: "08. 8 kHz", label: "8k" },
  { control: "09. 16 kHz", label: "16k" }
];
const DB_LIMIT = 12;
const BALANCE_LIMIT = 100;
const PLUGIN_MIN_DB = -48;
const PLUGIN_MAX_DB = 24;
const CLIP_RISK_DB = 12;
const BALANCE_MAX_DB = 48;
const DEFAULT_SCALE = { zeroPercent: -PLUGIN_MIN_DB / (PLUGIN_MAX_DB - PLUGIN_MIN_DB) * 100, percentPerDb: 100 / (PLUGIN_MAX_DB - PLUGIN_MIN_DB) };
const NEUTRAL_PERCENT = Math.round(DEFAULT_SCALE.zeroPercent);
function scaleFromEnv(env) {
  const number = (name) => {
    var _a;
    const text = ((_a = env[name]) != null ? _a : "").trim();
    if (!/^\d+(\.\d+)?$/.test(text)) {
      return null;
    }
    return Number(text);
  };
  const zero = number("EQ_ZERO_PERCENT");
  const perDb = number("EQ_PERCENT_PER_DB");
  return {
    zeroPercent: zero !== null && zero <= 100 ? zero : DEFAULT_SCALE.zeroPercent,
    percentPerDb: perDb !== null && perDb > 0 && perDb <= 100 ? perDb : DEFAULT_SCALE.percentPerDb
  };
}
function pluginRangeDb(scale = DEFAULT_SCALE) {
  return [-scale.zeroPercent / scale.percentPerDb, (100 - scale.zeroPercent) / scale.percentPerDb];
}
const PRESETS = {
  "Flat": [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  "Bass boost": [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
  "Treble boost": [0, 0, 0, 0, 0, 1, 2, 4, 5, 6],
  "Vocal": [-2, -2, -1, 1, 3, 4, 3, 1, 0, -1],
  "Rock": [4, 3, 2, 0, -1, -1, 1, 3, 4, 4],
  "Pop": [-1, 1, 3, 4, 3, 0, -1, -1, 1, 2],
  "Jazz": [3, 2, 1, 2, -2, -2, 0, 1, 2, 3],
  "Classical": [0, 0, 0, 0, 0, 0, -3, -3, -3, -4],
  "Loudness": [5, 4, 1, 0, -2, 2, 1, 1, 4, 5]
};
function flatSettings() {
  return { enabled: false, preamp: 0, balance: 0, bands: BANDS.map(() => 0) };
}
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
function dbToPercent(db, scale = DEFAULT_SCALE) {
  return Math.round(clamp(scale.zeroPercent + db * scale.percentPerDb, 0, 100));
}
function percentToDb(percent, scale = DEFAULT_SCALE) {
  return (percent - scale.zeroPercent) / scale.percentPerDb;
}
function clippingRisk(s) {
  return s.bands.some((b) => b + s.preamp > CLIP_RISK_DB);
}
function checkNumber(name, value, min, max) {
  if (typeof value != "number" || !Number.isFinite(value)) {
    throw new Error(`${name} must be a number`);
  }
  if (value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}`);
  }
  return value;
}
function validateEq(input, base = flatSettings()) {
  if (typeof input != "object" || input === null || Array.isArray(input)) {
    throw new Error("the settings must be an object");
  }
  const known = ["enabled", "preamp", "balance", "bands"];
  for (const key of Object.keys(input)) {
    if (!known.includes(key)) {
      throw new Error(`unknown setting: ${key.slice(0, 40)}`);
    }
  }
  const data = input;
  const result = { ...base, bands: [...base.bands] };
  if (data["enabled"] !== void 0) {
    if (typeof data["enabled"] != "boolean") {
      throw new Error("enabled must be true or false");
    }
    result.enabled = data["enabled"];
  }
  if (data["preamp"] !== void 0) {
    result.preamp = checkNumber("preamp", data["preamp"], -DB_LIMIT, DB_LIMIT);
  }
  if (data["balance"] !== void 0) {
    result.balance = Math.round(checkNumber("balance", data["balance"], -BALANCE_LIMIT, BALANCE_LIMIT));
  }
  if (data["bands"] !== void 0) {
    const bands = data["bands"];
    if (!Array.isArray(bands) || bands.length != BANDS.length) {
      throw new Error(`bands must be a list of ${BANDS.length} numbers`);
    }
    result.bands = bands.map((value, i) => checkNumber(`band ${i + 1}`, value, -DB_LIMIT, DB_LIMIT));
  }
  return result;
}
function bandValues(s, scale = DEFAULT_SCALE) {
  const [min, max] = pluginRangeDb(scale);
  const attenuation = BALANCE_MAX_DB * Math.abs(s.balance) / BALANCE_LIMIT;
  return BANDS.map((band, i) => {
    var _a;
    if (!s.enabled) {
      const flat = dbToPercent(0, scale);
      return { control: band.control, left: flat, right: flat };
    }
    const db = ((_a = s.bands[i]) != null ? _a : 0) + s.preamp;
    const left = clamp(db - (s.balance > 0 ? attenuation : 0), min, max);
    const right = clamp(db - (s.balance < 0 ? attenuation : 0), min, max);
    return { control: band.control, left: dbToPercent(left, scale), right: dbToPercent(right, scale) };
  });
}
function presetName(bands) {
  for (const [name, values] of Object.entries(PRESETS)) {
    if (values.length == bands.length && values.every((v, i) => v === bands[i])) {
      return name;
    }
  }
  return "";
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  BALANCE_LIMIT,
  BALANCE_MAX_DB,
  BANDS,
  CLIP_RISK_DB,
  DB_LIMIT,
  DEFAULT_SCALE,
  NEUTRAL_PERCENT,
  PLUGIN_MAX_DB,
  PLUGIN_MIN_DB,
  PRESETS,
  bandValues,
  clamp,
  clippingRisk,
  dbToPercent,
  flatSettings,
  percentToDb,
  pluginRangeDb,
  presetName,
  scaleFromEnv,
  validateEq
});
