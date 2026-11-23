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
  fifoPath: () => fifoPath
});
module.exports = __toCommonJS(spectrum_exports);
var fs = __toESM(require("fs"));
var import_websocket = require("websocket");
var import_spectrum_frame = require("./spectrum-frame.js");
var import_spectrum_pcm = require("./spectrum-pcm.js");
var import_loop_guard = require("./loop-guard.js");
const TICK_MS = 20;
const IDLE_POLL_MS = 100;
const IDLE_MS = 400;
const RETRY_FIFO_MS = 3e3;
const RETRY_EOF_MS = 300;
const READ_BYTES = 16384;
const MAX_READS_PER_TICK = 4;
const MAX_BUFFERED = 65536;
function fifoPath() {
  return process.env["SPECTRUM_FIFO"] || "/run/mpd/spectrum.fifo";
}
const readBuf = Buffer.allocUnsafe(READ_BYTES);
const packer = new import_spectrum_pcm.PcmPacker();
let pcmSeq = 0;
let freshFifo = false;
const clients = /* @__PURE__ */ new Set();
let fd = null;
let lastDataAt = 0;
let retryAt = 0;
let playing = false;
function wanted() {
  for (const c of clients) {
    if (c.visible) {
      return true;
    }
  }
  return false;
}
function fifoExists() {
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
  return { type: "state", available, playing, message: available ? "" : missingMessage() };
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
  packer.reset();
}
function stop() {
  closeFifo();
  playing = false;
}
function openFifo() {
  try {
    const opened = fs.openSync(fifoPath(), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    if (!fs.fstatSync(opened).isFIFO()) {
      fs.closeSync(opened);
      return false;
    }
    fd = opened;
    freshFifo = true;
    return true;
  } catch (e) {
    return false;
  }
}
function readFifo(handle) {
  return new Promise((resolve) => {
    fs.read(handle, readBuf, 0, READ_BYTES, null, (error, bytesRead) => {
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
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));
let sendErrorLogged = false;
function sendPcm(chunks) {
  for (const samples of chunks) {
    pcmSeq = pcmSeq + 1 >>> 0;
    const frame = (0, import_spectrum_frame.encodePcm)({ channels: packer.channels, rate: packer.rate, seq: pcmSeq, samples });
    const data = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
    for (const c of clients) {
      if (!c.visible) {
        continue;
      }
      if (c.conn.socket.writableLength > MAX_BUFFERED) {
        continue;
      }
      try {
        c.conn.sendBytes(data);
      } catch (e) {
        if (!sendErrorLogged && c.conn.socket.writable) {
          sendErrorLogged = true;
          console.log("spectrum: could not send a frame:", e);
        }
      }
    }
  }
}
async function tick() {
  if (!wanted()) {
    return null;
  }
  const now = Date.now();
  let delayMs = TICK_MS;
  if (fd === null && now >= retryAt && !openFifo()) {
    retryAt = now + RETRY_FIFO_MS;
    if (playing) {
      playing = false;
      broadcastState();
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
      if (!freshFifo) {
        sendPcm(packer.push(readBuf, result.bytes));
      }
      if (result.bytes < READ_BYTES) {
        break;
      }
    }
    freshFifo = false;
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
    return Math.max(delayMs, IDLE_POLL_MS);
  }
  return delayMs;
}
const loop = new import_loop_guard.SingleLoop(tick, stop, (e) => console.log("spectrum:", e));
function update() {
  if (wanted()) {
    loop.kick();
  } else {
    loop.halt();
  }
}
function onVisibleMessage(client, text) {
  const message = (0, import_spectrum_frame.parseVisible)(text);
  if (message) {
    client.visible = message.visible;
    update();
  }
}
function attach(upgradeServer, requestValidator) {
  const wsServer = new import_websocket.server({ httpServer: upgradeServer, autoAcceptConnections: false, maxReceivedFrameSize: 4096, maxReceivedMessageSize: 4096 });
  wsServer.on("request", (request) => {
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
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  attach,
  fifoPath
});
