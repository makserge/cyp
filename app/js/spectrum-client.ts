// The page's side of the spectrum analyser: one WebSocket to /spectrum (server: spectrum.ts) that delivers raw audio chunks
// (analysed in the page by spectrum-am.ts) and the server's state (is there a FIFO, is audio flowing).
// This module does no analysis. It tells the server whether it wants audio (analyser on screen, tab visible), so the
// server can stop reading the FIFO when nobody looks.
import { decodePcm, isSpectrumState } from "../../spectrum-frame.js";
import type { PcmFrame, SpectrumState } from "../../spectrum-frame.js";

const RECONNECT_MS = 5000;

type StateListener = (state: SpectrumState) => void;
type PcmListener = (frame: PcmFrame) => void;

let ws: WebSocket | null = null;
let started = false;
let wantsAudio = false;
let current: SpectrumState | null = null;
let timer: number | null = null;
let connecting = false;
const stateListeners: StateListener[] = [];
const pcmListeners: PcmListener[] = [];

function url(ticket: string): string {
	const u = new URL("spectrum", location.href);
	u.protocol = (u.protocol == "https:" ? "wss" : "ws");
	u.hash = "";
	u.search = "";
	u.searchParams.set("ticket", ticket);
	return u.href;
}

function sendVisible(): void {
	if (ws && ws.readyState == WebSocket.OPEN) { ws.send(JSON.stringify({ visible: wantsAudio })); }
}

function later(ms: number): void {
	if (timer !== null) { window.clearTimeout(timer); }
	timer = window.setTimeout(() => { timer = null; void connect(); }, ms);
}

function publish(state: SpectrumState): void {
	current = state;
	stateListeners.forEach(l => l(state));
}

async function connect(): Promise<void> {
	if (connecting || (ws && ws.readyState <= WebSocket.OPEN)) { return; }
	connecting = true;
	try {
		const response = await fetch("ticket", { method: "POST", headers: { "Content-Type": "application/json" } });
		const data: unknown = await response.json();
		if (typeof data != "object" || data === null || !("ticket" in data) || typeof data.ticket != "string") { throw new Error("no ticket"); }

		const socket = new WebSocket(url(data.ticket));
		socket.binaryType = "arraybuffer";
		ws = socket;
		socket.addEventListener("open", () => { sendVisible(); });
		socket.addEventListener("message", e => {
			if (typeof e.data == "string") {
				const message: unknown = JSON.parse(e.data);
				if (isSpectrumState(message)) { publish(message); }
			} else if (e.data instanceof ArrayBuffer) {
				const pcm = decodePcm(e.data);
				if (pcm) { pcmListeners.forEach(l => l(pcm)); }
			}
		});
		socket.addEventListener("close", () => { if (ws === socket) { ws = null; later(RECONNECT_MS); } });
	} catch (e) {
		later(RECONNECT_MS);
	} finally {
		connecting = false;
	}
}

export function startSpectrum(): void {
	if (started) { return; }
	started = true;
	void connect();
}

export function onSpectrumState(listener: StateListener): void {
	stateListeners.push(listener);
	if (current) { listener(current); }
}

export function onSpectrumPcm(listener: PcmListener): void { pcmListeners.push(listener); }

// The page wants audio (true) or not (false)
export function wantSpectrumAudio(wanted: boolean): void {
	if (wanted == wantsAudio) { return; }
	wantsAudio = wanted;
	sendVisible();
}
