// What the spectrum analyser server and the page agree on: the settings, the messages of the WebSocket
// (/spectrum) and the binary layout of one frame. No DSP here (see spectrum-math.ts), so the page can import it.

export const BANDS = 32;
export const FRAME_MAGIC = 0x53; // "S"
export const FRAME_VERSION = 1;
export const FRAME_HEADER = 8;

// Kept on the server (spectrum.json) and changed through POST /spectrum/settings: every client shows the same picture
export interface SpectrumSettings {
	enabled: boolean; // false = no spectrum work at all on the server and no strip on the page (for a board that is too slow)
	segments: number; // LED segments per bar, 4..48
	agc: boolean; // automatic gain: the bars use the full height for quiet and loud music
	agcReleaseMs: number; // how slowly the gain recovers after a loud passage, 500..30000
	peakHoldMs: number; // a peak marker stays this long before it falls, 0..3000
	peakFallPerSec: number; // fall speed of the peak marker, in bar heights per second, 0.1..5
	barFallPerSec: number; // fall speed of the bars, in bar heights per second, 0.5..20
	offsetMs: number; // delay of the picture relative to the FIFO, -200..500 (negative values: see README)
}

export function defaultSpectrumSettings(): SpectrumSettings {
	return { enabled: true, segments: 16, agc: true, agcReleaseMs: 4000, peakHoldMs: 800, peakFallPerSec: 0.8, barFallPerSec: 4, offsetMs: 0 };
}

export const SPECTRUM_LIMITS: Readonly<Record<keyof SpectrumSettings, [number, number]>> = {
	enabled: [0, 1],
	segments: [4, 48],
	agc: [0, 1],
	agcReleaseMs: [500, 30000],
	peakHoldMs: [0, 3000],
	peakFallPerSec: [0.1, 5],
	barFallPerSec: [0.5, 20],
	offsetMs: [-200, 500],
};

// Strict validation of posted settings; missing fields keep `base`, unknown ones are an error
export function validateSpectrum(input: unknown, base: SpectrumSettings = defaultSpectrumSettings()): SpectrumSettings {
	if (typeof input != "object" || input === null || Array.isArray(input)) { throw new Error("the settings must be an object"); }
	const data = input as Record<string, unknown>;
	const result: Record<string, number | boolean> = { ...base };
	for (const key of Object.keys(data)) {
		if (!(key in SPECTRUM_LIMITS)) { throw new Error(`unknown setting: ${key.slice(0, 40)}`); }
		const value = data[key];
		if (key == "agc" || key == "enabled") {
			if (typeof value != "boolean") { throw new Error(`${key} must be true or false`); }
			result[key] = value;
			continue;
		}
		const [min, max] = SPECTRUM_LIMITS[key as keyof SpectrumSettings];
		if (typeof value != "number" || !Number.isFinite(value)) { throw new Error(`${key} must be a number`); }
		if (value < min || value > max) { throw new Error(`${key} must be between ${min} and ${max}`); }
		result[key] = key == "segments" || key.endsWith("Ms") ? Math.round(value) : value;
	}
	return result as unknown as SpectrumSettings;
}

// SPECTRUM_ENABLED=0 (or false/off/no) forces the analyser off at start; any other value keeps the saved setting
export function enabledFromEnv(value: string | undefined, saved: boolean): boolean {
	if (value !== undefined && ["0", "false", "off", "no"].includes(value.trim().toLowerCase())) { return false; }
	return saved;
}

// What the server may do, decided from the setting and the clients (pure, so it is tested; spectrum.ts only obeys):
// - accept: new /spectrum WebSockets are accepted (refused when disabled)
// - read: the FIFO is open and the loop runs (enabled and at least one client wants frames; whether audio is
//   playing is only known by reading, so it does not enter here)
// - warmUp: the JIT warm-up may run (enabled and at least one client is attached)
export interface SpectrumGate { accept: boolean; read: boolean; warmUp: boolean }

export function spectrumGate(enabled: boolean, connectedClients: number, visibleClients: number): SpectrumGate {
	return { accept: enabled, read: enabled && visibleClients > 0, warmUp: enabled && connectedClients > 0 };
}

// Text messages from the server
export interface SpectrumState {
	type: "state";
	available: boolean; // the FIFO exists; if not, the page hides the analyser
	playing: boolean; // audio is flowing through the FIFO
	message: string;
	settings: SpectrumSettings;
}

// Text message from the page: it only says whether it wants frames (spectrum on screen, tab visible)
export interface SpectrumVisible {
	visible: boolean;
}

// One ready-to-draw frame
export interface SpectrumFrame {
	time: number; // ms, server clock
	segments: number;
	heights: Uint8Array; // lit segments per band, 0..segments
	peaks: Uint8Array; // segment of the peak marker per band, 0 = none, 1..segments
}

// 8 bytes header (magic, version, bands, segments, uint32 time) + one byte per band for heights + one for peaks
export function encodeFrame(frame: SpectrumFrame): Uint8Array {
	const bands = frame.heights.length;
	const out = new Uint8Array(FRAME_HEADER + bands * 2);
	const view = new DataView(out.buffer);
	out[0] = FRAME_MAGIC;
	out[1] = FRAME_VERSION;
	out[2] = bands;
	out[3] = frame.segments;
	view.setUint32(4, Math.floor(frame.time) >>> 0);
	out.set(frame.heights, FRAME_HEADER);
	out.set(frame.peaks, FRAME_HEADER + bands);
	return out;
}

// null for anything that is not a frame of this version
export function decodeFrame(buffer: ArrayBuffer): SpectrumFrame | null {
	if (buffer.byteLength < FRAME_HEADER) { return null; }
	const bytes = new Uint8Array(buffer);
	const view = new DataView(buffer);
	if (bytes[0] != FRAME_MAGIC || bytes[1] != FRAME_VERSION) { return null; }
	const bands = bytes[2] ?? 0;
	if (bands == 0 || buffer.byteLength != FRAME_HEADER + bands * 2) { return null; }
	return {
		time: view.getUint32(4),
		segments: bytes[3] ?? 0,
		heights: bytes.slice(FRAME_HEADER, FRAME_HEADER + bands),
		peaks: bytes.slice(FRAME_HEADER + bands),
	};
}

export function isSpectrumState(data: unknown): data is SpectrumState {
	return typeof data == "object" && data !== null && "type" in data && data.type == "state"
		&& "available" in data && typeof data.available == "boolean"
		&& "playing" in data && typeof data.playing == "boolean"
		&& "settings" in data && typeof data.settings == "object";
}
