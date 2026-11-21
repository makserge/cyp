// The page's side of the spectrum analyser: one WebSocket to /spectrum (server: spectrum.ts) that delivers ready-to-draw frames
// and the server's state/settings. The page does no analysis. It only tells the server whether it wants frames
// (analyser on screen and tab visible), so the server can stop reading the FIFO and computing when nobody looks.
import { decodeFrame, isSpectrumState } from "../../spectrum-frame.js";
import type { SpectrumFrame, SpectrumState } from "../../spectrum-frame.js";


const RECONNECT_MS = 5000;
const DISABLED_POLL_MS = 4000; // while the analyser is switched off: one cheap GET of the settings, no WebSocket

type StateListener = (state: SpectrumState) => void;
type FrameListener = (frame: SpectrumFrame) => void;

let ws: WebSocket | null = null;
let started = false;
let wantsFrames = false;
let current: SpectrumState | null = null;
let timer: number | null = null;
let connecting = false;
const stateListeners: StateListener[] = [];
const frameListeners: FrameListener[] = [];

function url(ticket: string): string {
	const u = new URL("spectrum", location.href);
	u.protocol = (u.protocol == "https:" ? "wss" : "ws");
	u.hash = "";
	u.search = "";
	u.searchParams.set("ticket", ticket);
	return u.href;
}

function sendVisible(): void {
	if (ws && ws.readyState == WebSocket.OPEN) { ws.send(JSON.stringify({ visible: wantsFrames })); }
}

function later(ms: number): void {
	if (timer !== null) { window.clearTimeout(timer); }
	timer = window.setTimeout(() => { timer = null; void connect(); }, ms);
}

function publish(state: SpectrumState): void {
	current = state;
	stateListeners.forEach(l => l(state));
}

// Is the analyser switched off on the server? Reads the settings (cheap). If they cannot be read (old server, network)
// this says "no" and the page behaves as before: it tries the WebSocket.
async function switchedOff(): Promise<boolean> {
	try {
		const response = await fetch("spectrum/settings", { cache: "no-store" });
		const data: unknown = await response.json();
		if (typeof data != "object" || data === null || !("ok" in data) || data.ok !== true || !("view" in data)) { return false; }
		const view = data.view as { settings?: { enabled?: unknown } };
		if (!view.settings || view.settings.enabled !== false) { return false; }
		const wasOff = current !== null && current.settings.enabled === false;
		if (!wasOff) { publish({ type: "state", available: false, playing: false, message: "", settings: view.settings as SpectrumState["settings"] }); }
		return true;
	} catch (e) {
		return false;
	}
}

async function connect(): Promise<void> {
	if (connecting || (ws && ws.readyState <= WebSocket.OPEN)) { return; }
	connecting = true;
	try {
		if (await switchedOff()) { later(DISABLED_POLL_MS); return; }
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
				const frame = decodeFrame(e.data);
				if (frame) { frameListeners.forEach(l => l(frame)); }
			}
		});
		socket.addEventListener("close", () => { if (ws === socket) { ws = null; later(RECONNECT_MS); } });
	} catch (e) {
		later(RECONNECT_MS);
	} finally {
		connecting = false;
	}
}

// The settings changed on this page (switched on or off): look at the server now instead of at the next poll
export function pokeSpectrum(): void {
	if (started) { later(0); }
}

export function startSpectrum(): void {
	if (started) { return; }
	started = true;
	connect();
}

export function onSpectrumState(listener: StateListener): void {
	stateListeners.push(listener);
	if (current) { listener(current); }
}

export function onSpectrumFrame(listener: FrameListener): void { frameListeners.push(listener); }

// The page wants frames (true) or not (false)
export function wantSpectrumFrames(wanted: boolean): void {
	if (wanted == wantsFrames) { return; }
	wantsFrames = wanted;
	sendVisible();
}
