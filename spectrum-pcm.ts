// Server side of the spectrum analyser: turns the raw bytes read from MPD's fifo (44100 Hz, signed 16 bit little endian,
// stereo, any number of bytes at a time) into chunks of mono samples at the same rate, ready for encodePcm
// (spectrum-frame.ts). Pure (no I/O), so it is tested (test/spectrum-pcm.test.ts).
// Cost: a few operations per sample, no FFT. Bandwidth: 88.2 kB/s (0.71 Mbit/s) of payload.

export const FIFO_RATE = 44100; // must match the format of the MPD fifo output (44100:16:2)
export const FIFO_FRAME_BYTES = 4; // one stereo frame: left and right, 16 bit each
export const CHUNK_MS = 40; // length of a chunk

export class PcmPacker {
	readonly rate = FIFO_RATE;
	readonly channels = 1; // left and right are averaged
	readonly chunkFrames: number; // 1764 samples in a full chunk of CHUNK_MS
	private out: Int16Array;
	private filled = 0; // samples written into out
	private carry = new Uint8Array(FIFO_FRAME_BYTES); // bytes of an unfinished stereo frame from the last push
	private carried = 0;

	// chunkMs: length of a chunk (only the tests use another one than CHUNK_MS)
	constructor(chunkMs: number = CHUNK_MS) {
		this.chunkFrames = Math.max(1, Math.round(FIFO_RATE * chunkMs / 1000));
		this.out = new Int16Array(this.chunkFrames);
	}

	// Converts `length` bytes of `data` and returns the chunks that are complete now (usually zero or one, several after a
	// long gap). Every returned array is its own copy.
	push(data: Uint8Array, length: number = data.length): Int16Array[] {
		const chunks: Int16Array[] = [];
		let i = 0;
		// finish a frame that was split between two reads
		while (this.carried > 0 && this.carried < FIFO_FRAME_BYTES && i < length) { this.carry[this.carried++] = data[i++] ?? 0; }
		if (this.carried == FIFO_FRAME_BYTES) {
			this.frame(s16(this.carry, 0), s16(this.carry, 2), chunks);
			this.carried = 0;
		}
		const end = i + Math.floor((length - i) / FIFO_FRAME_BYTES) * FIFO_FRAME_BYTES;
		for (; i < end; i += FIFO_FRAME_BYTES) { this.frame(s16(data, i), s16(data, i + 2), chunks); }
		while (i < length) { this.carry[this.carried++] = data[i++] ?? 0; }
		return chunks;
	}

	// Forget the unfinished chunk and frame (the FIFO was closed or reopened: what follows is not contiguous)
	reset(): void {
		this.filled = 0;
		this.carried = 0;
	}

	private frame(left: number, right: number, chunks: Int16Array[]): void {
		this.out[this.filled++] = (left + right) >> 1;
		if (this.filled == this.out.length) {
			chunks.push(this.out);
			this.out = new Int16Array(this.out.length);
			this.filled = 0;
		}
	}
}

function s16(bytes: Uint8Array, at: number): number {
	return (((bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8)) << 16) >> 16;
}
