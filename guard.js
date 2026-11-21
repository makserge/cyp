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
var guard_exports = {};
__export(guard_exports, {
  ErrorPolicy: () => ErrorPolicy,
  allowedHostnames: () => allowedHostnames,
  checkRequest: () => checkRequest,
  checkUpgrade: () => checkUpgrade,
  hostAllowed: () => hostAllowed,
  infoOf: () => infoOf,
  installProcessGuards: () => installProcessGuards,
  isJsonContentType: () => isJsonContentType,
  originAllowed: () => originAllowed,
  parseHost: () => parseHost,
  safeUrl: () => safeUrl
});
module.exports = __toCommonJS(guard_exports);
var os = __toESM(require("os"));
function parseHost(value) {
  var _a;
  const text = value.trim().toLowerCase();
  let match = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/.exec(text);
  if (!match) {
    match = /^([a-z0-9._-]+)(?::(\d{1,5}))?$/.exec(text);
  }
  if (!match || !match[1]) {
    return null;
  }
  return { hostname: match[1], port: (_a = match[2]) != null ? _a : "" };
}
function allowedHostnames(extra = process.env["ALLOWED_HOSTS"]) {
  const names = /* @__PURE__ */ new Set(["localhost", "127.0.0.1", "::1"]);
  const hostname = os.hostname().toLowerCase();
  if (hostname) {
    names.add(hostname);
    names.add(`${hostname}.local`);
  }
  for (const list of Object.values(os.networkInterfaces())) {
    for (const entry of list != null ? list : []) {
      names.add(entry.address.toLowerCase().replace(/%.*$/, ""));
    }
  }
  for (const name of (extra != null ? extra : "").split(",")) {
    const parsed = parseHost(name);
    if (parsed) {
      names.add(parsed.hostname);
    }
  }
  return names;
}
function hostAllowed(hostHeader, allowed) {
  if (!hostHeader) {
    return false;
  }
  const parsed = parseHost(hostHeader);
  return parsed !== null && allowed.has(parsed.hostname);
}
function originAllowed(origin, hostHeader) {
  if (origin === void 0) {
    return true;
  }
  if (!hostHeader) {
    return false;
  }
  try {
    const url = new URL(origin);
    if (url.protocol != "http:" && url.protocol != "https:") {
      return false;
    }
    return url.host.toLowerCase() == hostHeader.trim().toLowerCase();
  } catch (e) {
    return false;
  }
}
function isJsonContentType(value) {
  return /^application\/json\s*(;|$)/i.test((value != null ? value : "").trim());
}
function checkRequest(info, allowed) {
  if (!hostAllowed(info.host, allowed)) {
    return { status: 421, error: "unknown Host: open cyp by its address or host name, or add the name to ALLOWED_HOSTS" };
  }
  if (!originAllowed(info.origin, info.host)) {
    return { status: 403, error: "cross-site request refused" };
  }
  const changes = info.method != "GET" && info.method != "HEAD";
  if (changes && !isJsonContentType(info.contentType)) {
    return { status: 415, error: "Content-Type must be application/json" };
  }
  return null;
}
function checkUpgrade(info, allowed) {
  if (!hostAllowed(info.host, allowed)) {
    return { status: 421, error: "unknown Host" };
  }
  if (!originAllowed(info.origin, info.host)) {
    return { status: 403, error: "cross-site request refused" };
  }
  return null;
}
function infoOf(request) {
  var _a;
  return {
    method: (_a = request.method) != null ? _a : "GET",
    host: request.headers.host,
    origin: request.headers.origin,
    contentType: request.headers["content-type"]
  };
}
function safeUrl(raw) {
  const text = raw != null ? raw : "/";
  if (!text.startsWith("/") || text.startsWith("//")) {
    return null;
  }
  try {
    return new URL(text, "http://localhost");
  } catch (e) {
    return null;
  }
}
const FATAL_CODES = ["EADDRINUSE", "EACCES", "EADDRNOTAVAIL"];
class ErrorPolicy {
  constructor(limit = 20, windowMs = 6e4) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.times = [];
  }
  // true: the process should exit
  shouldExit(error, now = Date.now()) {
    const code = error == null ? void 0 : error.code;
    if (typeof code == "string" && FATAL_CODES.includes(code)) {
      return true;
    }
    this.times = this.times.filter((t) => now - t < this.windowMs);
    this.times.push(now);
    return this.times.length > this.limit;
  }
}
function installProcessGuards(log = console.log, policy = new ErrorPolicy()) {
  const handle = (kind) => (error) => {
    var _a;
    log(`${kind}: ${error instanceof Error ? (_a = error.stack) != null ? _a : error.message : String(error)}`);
    if (policy.shouldExit(error)) {
      log("fatal error or too many errors: exiting (systemd Restart=on-failure starts cyp again)");
      process.exit(1);
    }
  };
  process.on("uncaughtException", handle("uncaught exception"));
  process.on("unhandledRejection", handle("unhandled rejection"));
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  ErrorPolicy,
  allowedHostnames,
  checkRequest,
  checkUpgrade,
  hostAllowed,
  infoOf,
  installProcessGuards,
  isJsonContentType,
  originAllowed,
  parseHost,
  safeUrl
});
