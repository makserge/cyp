// What the spectrum analyser server and the page agree on: the messages of the WebSocket (/spectrum) and the binary
// layout of the audio chunks. There are no settings: the analyser is one fixed preset (app/js/spectrum-preset.ts).
// The server forwards raw mono audio ("pcm" frames) and the page analyses it (spectrum-dsp.ts) and draws it (spectrum-bars.ts).
// No DSP here, so the page can import it.

// --- raw audio ("pcm") frames ---
// The server converts what MPD's fifo delivers (44100 Hz, 16 bit, stereo) to mono and sends it in chunks of about
// 40 ms. Layout: 12 bytes header (magic, version, channels, reserved, uint32 sample rate, uint32 sequence number; big
// endian) followed by interleaved signed 16 bit little endian samples. The sequence number counts every chunk the
// server made, so a page sees the chunks it did not get (a slow connection) as a gap.
export const PCM_MAGIC = 0x50; // "P"
export const PCM_VERSION = 1;
export const PCM_HEADER = 12;

export interface PcmFrame {
	channels: number; // 1 (mono) or 2
	rate: number; // Hz
	seq: number; // uint32, wraps
	samples: Int16Array; // interleaved, length is a multiple of channels
}

export function encodePcm(frame: PcmFrame): Uint8Array {
	const out = new Uint8Array(PCM_HEADER + frame.samples.length * 2);
	const view = new DataView(out.buffer);
	out[0] = PCM_MAGIC;
	out[1] = PCM_VERSION;
	out[2] = frame.channels;
	view.setUint32(4, frame.rate >>> 0);
	view.setUint32(8, frame.seq >>> 0);
	for (let i = 0; i < frame.samples.length; i++) { view.setInt16(PCM_HEADER + i * 2, frame.samples[i] ?? 0, true); }
	return out;
}

// null for anything that is not a pcm frame of this version
export function decodePcm(buffer: ArrayBuffer): PcmFrame | null {
	if (buffer.byteLength < PCM_HEADER) { return null; }
	const bytes = new Uint8Array(buffer);
	if (bytes[0] != PCM_MAGIC || bytes[1] != PCM_VERSION) { return null; }
	const channels = bytes[2] ?? 0;
	const payload = buffer.byteLength - PCM_HEADER;
	if ((channels != 1 && channels != 2) || payload % (2 * channels) != 0) { return null; }
	const view = new DataView(buffer);
	const rate = view.getUint32(4);
	if (rate < 8000 || rate > 96000) { return null; }
	const samples = new Int16Array(payload / 2);
	for (let i = 0; i < samples.length; i++) { samples[i] = view.getInt16(PCM_HEADER + i * 2, true); }
	return { channels, rate, seq: view.getUint32(8), samples };
}

// Text messages from the server
export interface SpectrumState {
	type: "state";
	available: boolean; // the FIFO exists; if not, the page hides the analyser
	playing: boolean; // audio is flowing through the FIFO
	message: string;
}

export function isSpectrumState(data: unknown): data is SpectrumState {
	return typeof data == "object" && data !== null && "type" in data && data.type == "state"
		&& "available" in data && typeof data.available == "boolean"
		&& "playing" in data && typeof data.playing == "boolean";
}

// Text message from the page: whether it wants audio (strip on screen, tab visible, audio context running)
export interface SpectrumVisible {
	visible: boolean;
}

// null for anything that is not a well-formed message of the page
export function parseVisible(text: string): { visible: boolean } | null {
	try {
		const data: unknown = JSON.parse(text);
		if (typeof data != "object" || data === null || !("visible" in data) || typeof data.visible != "boolean") { return null; }
		return { visible: data.visible };
	} catch (e) {
		return null;
	}
}
