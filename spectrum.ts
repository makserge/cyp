// Spectrum analyser, server side. MPD has a "fifo" audio output that gets the same audio as the sound card
// (paced by playback). This module reads that FIFO and forwards its audio over a WebSocket (/spectrum) as small binary
// chunks: bytes converted to mono 16 bit by spectrum-pcm.ts, 40 ms per chunk, no FFT here. The page analyses and draws
// them itself (app/js/spectrum-am.ts, spectrum-dsp.ts, spectrum-bars.ts). There are no
// settings: the look is one fixed preset on the page (app/js/spectrum-preset.ts).
// The FIFO is only open while a client has the analyser on screen (tab visible); one reader
// serves all clients. A client that is slow is skipped instead of queued.
import * as fs from "fs";
import * as http from "http";
import { server as WebSocketServer } from "websocket";
import type { Connection } from "websocket";
import { encodePcm, parseVisible } from "./spectrum-frame.js";
import type { SpectrumState } from "./spectrum-frame.js";
import { PcmPacker } from "./spectrum-pcm.js";
import { SingleLoop } from "./loop-guard.js";

const TICK_MS = 20; // how often the FIFO is polled
const IDLE_POLL_MS = 100; // no audio: poll gently
const IDLE_MS = 400; // no audio for this long: playback is paused or stopped
const RETRY_FIFO_MS = 3000; // FIFO missing: look again this often
const RETRY_EOF_MS = 300; // FIFO without a writer (MPD not playing): look again this often
const READ_BYTES = 16384; // per read; the buffer is reused
const MAX_READS_PER_TICK = 4; // 64 KiB = the size of a pipe, so a late loop still empties the FIFO
const MAX_BUFFERED = 65536; // do not queue more than this per slow client (0.7 s of audio): chunks are skipped instead

export function fifoPath(): string {
	return process.env["SPECTRUM_FIFO"] || "/run/mpd/spectrum.fifo";
}

const readBuf = Buffer.allocUnsafe(READ_BYTES);
const packer = new PcmPacker();
let pcmSeq = 0; // numbers every chunk made, whether or not a client got it
let freshFifo = false; // the FIFO was just opened: what it holds is old audio (MPD fills it while nobody reads), not sent

interface Client {
	conn: Connection;
	visible: boolean;
}

const clients = new Set<Client>();
let fd: number | null = null;
let lastDataAt = 0;
let retryAt = 0;
let playing = false;

function wanted(): boolean {
	for (const c of clients) { if (c.visible) { return true; } }
	return false;
}

// The FIFO exists and is a FIFO (checked without opening it, so no reader is added)
function fifoExists(): boolean {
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
	return { type: "state", available, playing, message: available ? "" : missingMessage() };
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
	packer.reset();
}

// The loop has ended (nobody watches): release the FIFO. Runs only when no tick is in progress.
function stop(): void {
	closeFifo();
	playing = false;
}

function openFifo(): boolean {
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

const yieldToLoop = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

let sendErrorLogged = false;

// Audio chunks to the visible clients; the numbering lets a page see a chunk it missed
function sendPcm(chunks: Int16Array[]): void {
	for (const samples of chunks) {
		pcmSeq = (pcmSeq + 1) >>> 0;
		const frame = encodePcm({ channels: packer.channels, rate: packer.rate, seq: pcmSeq, samples });
		// The websocket library accepts only a Buffer in sendBytes (a plain Uint8Array throws "You must pass a Node Buffer
		// object"), so the frame is wrapped once (no copy) for all clients.
		const data = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
		for (const c of clients) {
			if (!c.visible) { continue; }
			if (c.conn.socket.writableLength > MAX_BUFFERED) { continue; } // slow client: skip this chunk
			try {
				c.conn.sendBytes(data);
			} catch (e) {
				// a closing connection is normal; anything else is logged once, so a failure is never silent again
				if (!sendErrorLogged && c.conn.socket.writable) { sendErrorLogged = true; console.log("spectrum: could not send a frame:", e); }
			}
		}
	}
}

// One step of the read loop. SingleLoop guarantees that two steps never run at once (a visible-message, a client
// connecting or closing used to start a second chain while a read was waiting). Returns the delay until the next
// step, or null to end the loop.
async function tick(): Promise<number | null> {
	if (!wanted()) { return null; }
	const now = Date.now();
	let delayMs = TICK_MS;

	if (fd === null && now >= retryAt && !openFifo()) {
		retryAt = now + RETRY_FIFO_MS;
		if (playing) { playing = false; broadcastState(); }
	}

	let gotData = false;
	if (fd !== null) {
		// read what is there (at most 64 KiB, a read at a time with the event loop in between)
		let eof = false;
		for (let i = 0; i < MAX_READS_PER_TICK && fd !== null; i++) {
			if (i > 0) { await yieldToLoop(); }
			const result = await readFifo(fd);
			if (result.kind == "empty") { break; }
			if (result.kind == "eof") { eof = true; break; }
			gotData = true;
			if (!freshFifo) { sendPcm(packer.push(readBuf, result.bytes)); }
			if (result.bytes < READ_BYTES) { break; }
		}
		freshFifo = false;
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
		return Math.max(delayMs, IDLE_POLL_MS); // nothing to show: poll gently
	}
	return delayMs;
}

const loop = new SingleLoop(tick, stop, e => console.log("spectrum:", e));

function update(): void {
	if (wanted()) { loop.kick(); } else { loop.halt(); }
}

function onVisibleMessage(client: Client, text: string): void {
	const message = parseVisible(text); // not ours: ignored
	if (message) {
		client.visible = message.visible;
		update();
	}
}

// Attach the /spectrum WebSocket to a server object that receives only the upgrade requests of that path
// (index.ts routes them). requestValidator is the same one-time-ticket check as for the MPD connection.
export function attach(upgradeServer: http.Server, requestValidator: (request: { resourceURL: { query: Record<string, string | undefined> } }) => boolean): void {
	const wsServer = new WebSocketServer({ httpServer: upgradeServer, autoAcceptConnections: false, maxReceivedFrameSize: 4096, maxReceivedMessageSize: 4096 });
	wsServer.on("request", request => {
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
