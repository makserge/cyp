// Spectrum analyser, server side. MPD has a "fifo" audio output that gets the same audio as the sound card
// (paced by playback). This module reads that FIFO, runs the FFT, the 32 log-spaced bands, the AGC,
// bar fall-off, peak hold and the visual offset (all in spectrum-math.ts) and sends ready-to-draw frames
// over a WebSocket (/spectrum): the page only paints segments. Settings are kept here (spectrum.json), so every
// client shows the same picture.
// The FIFO is only open, and the FFT only runs, while a client has the analyser on screen and audio is flowing.
// Load control (the target is a 1 GHz single-core board, see CHANGES-2026-11-16.md, section 8): at most one analysis
// per hop (40 ms) and at most 25 frames a second; whatever audio piled up while the loop was late is not analysed
// (only the newest window is; the time that passed goes into the bar/AGC dynamics); if one analysis took long the next
// poll waits 4 times as long (at most 20% of a core); no step blocks the event loop for more than a few ms.
import * as fs from "fs";
import * as path from "path";
import * as http from "http";
import { server as WebSocketServer } from "websocket";
import type { Connection } from "websocket";
import { performance } from "perf_hooks";
import { DelayLine, HOP_MS, PcmTail, SpectrumEngine, fftSizeFromEnv, warmUp } from "./spectrum-math.js";
import { defaultSpectrumSettings, enabledFromEnv, encodeFrame, spectrumGate, validateSpectrum } from "./spectrum-frame.js";
import type { SpectrumSettings, SpectrumState } from "./spectrum-frame.js";
import type { SpectrumResult, SpectrumView } from "./api.js";
import { writeFileAtomic } from "./fs-safe.js";
import { SingleLoop } from "./loop-guard.js";

const TICK_MS = 20; // how often the FIFO is polled (an analysis happens when a hop of audio has come in)
const MIN_TICK_MS = 5;
const MIN_FRAME_GAP_MS = 35; // frames go out at most every 35 ms (25 fps with timer jitter)
const BUSY_FACTOR = 4; // after an analysis of c ms the next poll comes at least 4*c ms later: at most 20% of a core
const IDLE_MS = 400; // no audio for this long: playback is paused or stopped
const RETRY_FIFO_MS = 3000; // FIFO missing: look again this often
const RETRY_EOF_MS = 300; // FIFO without a writer (MPD not playing): look again this often
const READ_BYTES = 16384; // per read; the buffer is reused
const MAX_READS_PER_TICK = 4; // 64 KiB = the size of a pipe, so a late loop still empties the FIFO
const MAX_BUFFERED = 16384; // do not queue more than this per slow client; frames are skipped instead
const SAMPLE_RATE = 44100; // must match the format of the MPD fifo output (44100:16:2)

export function fifoPath(): string {
	return process.env["SPECTRUM_FIFO"] || "/run/mpd/spectrum.fifo";
}

function settingsFile(): string {
	return process.env["SPECTRUM_SETTINGS"] || path.join(__dirname, "spectrum.json");
}

export function loadSettings(): SpectrumSettings {
	try {
		return validateSpectrum(JSON.parse(fs.readFileSync(settingsFile(), "utf8")));
	} catch (e) {
		return defaultSpectrumSettings();
	}
}

let settings = loadSettings();
// SPECTRUM_ENABLED=0 forces the analyser off at start (the page can switch it on again later)
settings = { ...settings, enabled: enabledFromEnv(process.env["SPECTRUM_ENABLED"], settings.enabled) };
const engine = new SpectrumEngine(SAMPLE_RATE, HOP_MS, fftSizeFromEnv(process.env["SPECTRUM_FFT"]));
// of the audio that was read only the newest window is converted (PcmTail)
const tail = new PcmTail(engine.fftSize);
const readBuf = Buffer.allocUnsafe(READ_BYTES);
engine.setSettings(settings);
const delay = new DelayLine();
const started = Date.now();

// JIT warm-up in the background (see warmUp in spectrum-math.ts): one analysis every 40 ms, starting 3 s after a client
// attached. It runs only while the analyser is enabled and a client is attached (a disabled analyser does no work at all);
// it is paused when that stops being true and finishes once. The timers do not keep the process alive.
let warmStep: (() => boolean) | null = null;
let warmDone = false;
let warmTimer: NodeJS.Timeout | null = null;

function warmNext(): void {
	warmTimer = null;
	if (!spectrumGate(settings.enabled, clients.size, 0).warmUp || !warmStep) { return; }
	try {
		if (warmStep()) { warmTimer = setTimeout(warmNext, HOP_MS); warmTimer.unref(); } else { warmDone = true; warmStep = null; }
	} catch (e) { warmDone = true; warmStep = null; /* only a warm-up */ }
}

function updateWarmUp(): void {
	const allowed = spectrumGate(settings.enabled, clients.size, 0).warmUp;
	if (allowed && !warmDone && !warmTimer) {
		if (!warmStep) { warmStep = warmUp(SAMPLE_RATE, engine.fftSize); }
		warmTimer = setTimeout(warmNext, 3000);
		warmTimer.unref();
	} else if (!allowed && warmTimer) {
		clearTimeout(warmTimer);
		warmTimer = null;
	}
}

interface Client {
	conn: Connection;
	visible: boolean;
}

const clients = new Set<Client>();
let fd: number | null = null;
let lastSentAt = 0;
let lastDataAt = 0;
let retryAt = 0;
let playing = false;
let fifoMessage = "";
let lastTick = 0;
let silentSent = true; // the last frame sent was empty: nothing more to send while idle

function wanted(): boolean {
	let visible = 0;
	for (const c of clients) { if (c.visible) { visible++; } }
	return spectrumGate(settings.enabled, clients.size, visible).read;
}

// The FIFO exists and is a FIFO (checked without opening it, so no reader is added)
function fifoExists(): boolean {
	if (!settings.enabled) { return false; } // disabled: not even a stat
	try {
		return fs.statSync(fifoPath()).isFIFO();
	} catch (e) {
		return false;
	}
}

function missingMessage(): string {
	return `No FIFO at ${fifoPath()}. Add an output of type "fifo" to mpd.conf (see README, section Spectrum analyser) and restart MPD.`;
}

function state(): SpectrumState {
	const available = fifoExists();
	return { type: "state", available, playing, message: available || !settings.enabled ? "" : missingMessage(), settings };
}

function broadcastState(): void {
	const text = JSON.stringify(state());
	for (const c of clients) { try { c.conn.sendUTF(text); } catch (e) { /* closing */ } }
}

function closeFifo(): void {
	if (fd !== null) {
		try { fs.closeSync(fd); } catch (e) { /* already closed */ }
		fd = null;
	}
	tail.reset();
}

// The loop has ended (nobody watches): release the FIFO. Runs only when no tick is in progress.
function stop(): void {
	closeFifo();
	delay.clear();
	if (playing) { playing = false; }
	silentSent = true;
}

function openFifo(): boolean {
	try {
		const opened = fs.openSync(fifoPath(), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
		if (!fs.fstatSync(opened).isFIFO()) {
			fs.closeSync(opened);
			fifoMessage = `${fifoPath()} is not a FIFO`;
			return false;
		}
		fd = opened;
		fifoMessage = "";
		return true;
	} catch (e) {
		fifoMessage = missingMessage();
		return false;
	}
}

type ReadResult = { kind: "data"; bytes: number } | { kind: "empty" } | { kind: "eof" };

// reads into the shared readBuf, so the result is only valid until the next read
function readFifo(handle: number): Promise<ReadResult> {
	return new Promise(resolve => {
		fs.read(handle, readBuf, 0, READ_BYTES, null, (error, bytesRead) => {
			if (error) { resolve(error.code == "EAGAIN" ? { kind: "empty" } : { kind: "eof" }); }
			else if (bytesRead === 0) { resolve({ kind: "eof" }); }
			else { resolve({ kind: "data", bytes: bytesRead }); }
		});
	});
}

// Gives the tail to the engine, which analyses the newest window once. Returns the frame (or null) and the time it took.
function analyseTail(): { frame: ReturnType<SpectrumEngine["push"]>; ms: number } {
	const begin = performance.now();
	const { samples, skipped } = tail.take();
	const frame = engine.push(samples, skipped);
	return { frame, ms: performance.now() - begin };
}

const yieldToLoop = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

function send(frame: Uint8Array): void {
	for (const c of clients) {
		if (!c.visible) { continue; }
		if (c.conn.socket.writableLength > MAX_BUFFERED) { continue; } // slow client: skip this frame
		try { c.conn.sendBytes(frame); } catch (e) { /* closing */ }
	}
}

// One step of the read loop. SingleLoop guarantees that two steps never run at once (a visible-message, a client
// connecting or closing used to start a second chain while a read was waiting). Returns the delay until the next
// step, or null to end the loop.
async function tick(): Promise<number | null> {
	if (!wanted()) { return null; }
	const begin = performance.now();
	const now = Date.now();
	const elapsed = lastTick ? Math.min(250, now - lastTick) : TICK_MS;
	lastTick = now;
	let delayMs = TICK_MS;
	let analysisMs = 0;

	if (fd === null && now >= retryAt) {
		if (!openFifo()) {
			retryAt = now + RETRY_FIFO_MS;
			if (playing) { playing = false; broadcastState(); }
		}
	}

	let gotData = false;
	if (fd !== null) {
		// read what is there (at most 64 KiB, a read at a time with the event loop in between) and keep its newest window
		let eof = false;
		for (let i = 0; i < MAX_READS_PER_TICK && fd !== null; i++) {
			if (i > 0) { await yieldToLoop(); }
			const result = await readFifo(fd);
			if (result.kind == "empty") { break; }
			if (result.kind == "eof") { eof = true; break; }
			gotData = true;
			tail.append(readBuf, result.bytes);
			if (result.bytes < READ_BYTES) { break; }
		}
		// one analysis when a hop of audio has come in (counting the part of a hop the engine already has), however much more there is
		if (gotData && tail.pendingFrames >= engine.samplesUntilHop) {
			const done = analyseTail();
			analysisMs = done.ms;
			if (done.frame) { delay.push(done.frame, Date.now()); silentSent = false; }
		}
		if (eof) { // no writer: reopen later
			closeFifo();
			retryAt = now + RETRY_EOF_MS;
		}
	} else if (now < retryAt) {
		delayMs = Math.min(TICK_MS * 2, retryAt - now);
	}

	if (gotData) {
		lastDataAt = now;
		if (!playing) { playing = true; broadcastState(); }
	} else if (now - lastDataAt > IDLE_MS) {
		if (playing) { playing = false; broadcastState(); }
		// let the bars fall to zero, then stop sending
		if (!silentSent) {
			const start = performance.now();
			const frame = engine.pushSilence(Math.round(SAMPLE_RATE * elapsed / 1000));
			analysisMs = performance.now() - start;
			if (frame) {
				delay.push(frame, Date.now());
				if (frame.heights.every(h => h == 0) && frame.peaks.every(p => p == 0)) { silentSent = true; }
			}
		}
	}

	// at most 25 frames a second: a frame that is held back here is sent at the next poll (newer ones replace it)
	const t = Date.now();
	if (t - lastSentAt >= MIN_FRAME_GAP_MS) {
		const ready = delay.take(t, settings.offsetMs);
		if (ready) { send(encodeFrame({ ...ready, time: t - started })); lastSentAt = t; }
	}

	// while idle with nothing to show, poll gently
	const idle = !gotData && silentSent && delay.length == 0;
	if (idle) { return Math.max(delayMs, 100); }
	// behind (an analysis took long): wait longer instead of queueing work, so the load stays below 1/(1+BUSY_FACTOR)
	const spent = performance.now() - begin;
	return Math.max(MIN_TICK_MS, delayMs - spent, analysisMs * BUSY_FACTOR);
}

const loop = new SingleLoop(tick, stop, e => console.log("spectrum:", e));

function update(): void {
	updateWarmUp();
	if (wanted()) {
		if (!loop.active) { lastTick = 0; }
		loop.kick();
	} else {
		loop.halt();
	}
}

function onVisibleMessage(client: Client, text: string): void {
	try {
		const data: unknown = JSON.parse(text);
		if (typeof data == "object" && data !== null && "visible" in data && typeof data.visible == "boolean") {
			client.visible = data.visible;
			update();
		}
	} catch (e) {
		// not ours: ignore
	}
}

// Attach the /spectrum WebSocket to a server object that receives only the upgrade requests of that path
// (index.ts routes them). requestValidator is the same one-time-ticket check as for the MPD connection.
export function attach(upgradeServer: http.Server, requestValidator: (request: { resourceURL: { query: Record<string, string | undefined> } }) => boolean): void {
	const wsServer = new WebSocketServer({ httpServer: upgradeServer, autoAcceptConnections: false, maxReceivedFrameSize: 4096, maxReceivedMessageSize: 4096 });
	wsServer.on("request", request => {
		if (!spectrumGate(settings.enabled, clients.size, 0).accept) { return request.reject(503, "Spectrum analyser is disabled"); }
		if (!requestValidator(request)) { return request.reject(); }
		const conn = request.accept();
		const client: Client = { conn, visible: false };
		clients.add(client);
		conn.on("message", message => { if (message.type == "utf8" && message.utf8Data) { onVisibleMessage(client, message.utf8Data); } });
		const gone = () => { clients.delete(client); update(); };
		conn.on("close", gone);
		conn.on("error", gone);
		conn.sendUTF(JSON.stringify(state()));
		update();
	});
}

// The analyser was switched off: tell every page (state with enabled=false), close the sockets with a reason, stop all work
function closeAllClients(): void {
	broadcastState();
	for (const c of [...clients]) {
		try { c.conn.close(1000, "Spectrum analyser is disabled"); } catch (e) { /* already closing */ }
	}
	clients.clear();
}

export function view(): SpectrumView {
	const available = fifoExists();
	const message = !settings.enabled ? "" : available ? fifoMessage : missingMessage();
	return { settings, fifoPath: fifoPath(), available, message };
}

function readBody(request: http.IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		let body = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => {
			body += chunk;
			if (body.length > 4096) { reject(new Error("request too large")); request.destroy(); }
		});
		request.on("end", () => resolve(body));
		request.on("error", reject);
	});
}

function sendJson(response: http.ServerResponse, status: number, data: unknown): void {
	response.writeHead(status, { "Content-Type": "application/json" });
	response.end(JSON.stringify(data));
}

// GET /spectrum/settings and POST /spectrum/settings (JSON, partial). Returns true if the request was for them
export function handle(request: http.IncomingMessage, response: http.ServerResponse, url: URL): boolean {
	if (url.pathname != "/spectrum/settings") { return false; }

	if (request.method == "GET") {
		sendJson(response, 200, { ok: true, view: view() } satisfies SpectrumResult);
		return true;
	}
	if (request.method == "POST") {
		if (!String(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
			request.resume();
			sendJson(response, 415, { ok: false, error: "Content-Type must be application/json" } satisfies SpectrumResult);
			return true;
		}
		readBody(request).then(body => {
			let next: SpectrumSettings;
			try {
				next = validateSpectrum(JSON.parse(body || "{}"), settings);
			} catch (error) {
				return sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) } satisfies SpectrumResult);
			}
			const wasEnabled = settings.enabled;
			settings = next;
			engine.setSettings(settings);
			try {
				writeFileAtomic(settingsFile(), JSON.stringify(settings, null, 2));
			} catch (e) {
				console.log("spectrum: could not save the settings:", e);
			}
			if (wasEnabled && !settings.enabled) { closeAllClients(); } else { broadcastState(); }
			update(); // off: stops the loop, the FIFO and the warm-up; on: the pages (which reconnect) start it again
			sendJson(response, 200, { ok: true, view: view() } satisfies SpectrumResult);
		}).catch(error => sendJson(response, 400, { ok: false, error: String(error) } satisfies SpectrumResult));
		return true;
	}
	sendJson(response, 405, { ok: false, error: "method not allowed" } satisfies SpectrumResult);
	return true;
}
