"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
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
var fs = __toESM(require("fs"));
var path = __toESM(require("path"));
var http = __toESM(require("http"));
var crypto = __toESM(require("crypto"));
var import_child_process = require("child_process");
var import_node_static = require("node-static");
var import_ws2mpd = require("ws2mpd");
var fetcher = __toESM(require("./fetcher.js"));
var eq = __toESM(require("./eq.js"));
var spectrum = __toESM(require("./spectrum.js"));
var import_guard = require("./guard.js");
(0, import_guard.installProcessGuards)();
const app = new import_node_static.Server("./app");
const port = Number(process.argv[2] || process.env.PORT || 8080);
const tickets = [];
function handleTicket(request, response) {
  request.resume().on("end", () => {
    const ticket = crypto.randomBytes(16).toString("hex");
    tickets.push(ticket);
    if (tickets.length > 10) {
      tickets.shift();
    }
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ ticket }));
  });
}
function handleShutdown(response) {
  console.log("System shutdown requested");
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify({ ok: true }));
  (0, import_child_process.exec)("sudo /usr/sbin/shutdown -h now", (error, _stdout, stderr) => {
    if (error) {
      console.log("Shutdown error", error, stderr);
    }
  });
}
function handleRefresh(response) {
  console.log("Refresh requested: updating MPD database");
  response.setHeader("Content-Type", "application/json");
  fetcher.updateLibrary("refresh").then((result) => {
    if (!result.ok) {
      console.log("Refresh error", result.error);
    }
  });
  response.end(JSON.stringify({ ok: true }));
}
let allowed = (0, import_guard.allowedHostnames)();
let allowedAt = Date.now();
function allowedNow() {
  if (Date.now() - allowedAt > 5e3) {
    allowed = (0, import_guard.allowedHostnames)();
    allowedAt = Date.now();
  }
  return allowed;
}
function reject(response, status, error) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ ok: false, error }));
}
function onRequest(request, response) {
  const url = (0, import_guard.safeUrl)(request.url);
  if (!url) {
    request.resume();
    return reject(response, 400, "bad request URL");
  }
  const refused = (0, import_guard.checkRequest)((0, import_guard.infoOf)(request), allowedNow());
  if (refused) {
    request.resume();
    return reject(response, refused.status, refused.error);
  }
  if (fetcher.handle(request, response, url)) {
    return;
  }
  if (eq.handle(request, response, url)) {
    return;
  }
  if (spectrum.handle(request, response, url)) {
    return;
  }
  const method = request.method;
  const pathname = url.pathname;
  if (method == "POST" && pathname == "/ticket") {
    return handleTicket(request, response);
  }
  if (method == "POST" && pathname == "/shutdown") {
    return handleShutdown(response);
  }
  if (method == "POST" && pathname == "/refresh") {
    return handleRefresh(response);
  }
  request.on("end", () => app.serve(request, response)).resume();
}
function requestValidator(request) {
  const ticket = request.resourceURL.query["ticket"];
  const index = tickets.indexOf(ticket != null ? ticket : "");
  if (index > -1) {
    tickets.splice(index, 1);
    return true;
  }
  return false;
}
function loadPasswords() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(__dirname, "passwords.json"), "utf8"));
    if (typeof data == "object" && data !== null && !Array.isArray(data)) {
      const passwords2 = {};
      for (const [server, password] of Object.entries(data)) {
        if (typeof password == "string") {
          passwords2[server] = password;
        }
      }
      console.log("loaded passwords.json file");
      return passwords2;
    }
  } catch (e) {
  }
  console.log("no passwords.json found");
  return {};
}
let lastTick = Date.now();
setInterval(() => {
  const now = Date.now();
  const lag = now - lastTick - 1e3;
  lastTick = now;
  if (lag > 500) {
    console.log(`server was busy for ${lag} ms`);
  }
}, 1e3).unref();
const httpServer = http.createServer(onRequest).listen(port, "0.0.0.0");
const passwords = loadPasswords();
const mpdUpgrades = http.createServer();
const spectrumUpgrades = http.createServer();
httpServer.on("upgrade", (request, socket, head) => {
  var _a;
  const url = (0, import_guard.safeUrl)(request.url);
  const refused = url ? (0, import_guard.checkUpgrade)((0, import_guard.infoOf)(request), allowedNow()) : { status: 400, error: "bad request URL" };
  if (!url || refused) {
    socket.write(`HTTP/1.1 ${(_a = refused == null ? void 0 : refused.status) != null ? _a : 400} Refused

Connection: close

Content-Length: 0



`);
    socket.destroy();
    return;
  }
  (url.pathname.endsWith("/spectrum") ? spectrumUpgrades : mpdUpgrades).emit("upgrade", request, socket, head);
});
(0, import_ws2mpd.ws2mpd)(mpdUpgrades, requestValidator, passwords);
spectrum.attach(spectrumUpgrades, requestValidator);
(0, import_ws2mpd.logging)(false);
fetcher.startTimer();
const eqProblem = eq.problem();
if (eqProblem) {
  console.log("equaliser:", eqProblem);
}
eq.restore().catch((error) => console.log("equaliser:", error));
