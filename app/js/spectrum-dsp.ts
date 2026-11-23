// The analysis of the spectrum analyser, in plain JavaScript: no AudioContext, no AnalyserNode, no DOM. It computes what
// the Web Audio AnalyserNode computes (https://webaudio.github.io/web-audio-api/#fft-windowing-and-smoothing-over-time),
// so the picture looks the same as it did when an AnalyserNode did it, but it needs no user gesture (a browser keeps an
// AudioContext suspended until one) and costs very little:
//
//   1. the latest fftSize samples (mono, -1..1) are multiplied by a Blackman window (alpha 0.16)
//   2. a radix-2 FFT gives X[k], k = 0 .. fftSize/2 - 1
//   3. magnitude |X[k]| / fftSize
//   4. smoothing over time: S[k] = tau * S_previous[k] + (1 - tau) * |X[k]| / fftSize        (tau = smoothingTimeConstant)
//   5. dB: 20 * log10(S[k])                                                                  (getFloatFrequencyData)
//
// One call of analyse() is one "analysis", exactly like one getFloatFrequencyData() call: the smoothing advances by one
// step per call, so tau is per drawn frame (30 a second) as it was.
// Tested in test/spectrum-dsp.test.ts. The picture itself (bands, LEDs, peaks) is in spectrum-bars.ts.

// Radix-2 decimation-in-time FFT of a fixed power-of-two size. Tables are made once; transform() allocates nothing.
export class Fft {
	readonly size: number;
	private readonly cos: Float64Array;
	private readonly sin: Float64Array;
	readonly reversed: Uint32Array; // reversed[i] = i with its bits reversed (log2(size) bits)

	constructor(size: number) {
		if (!Number.isInteger(size) || size < 2 || (size & (size - 1)) != 0) { throw new Error(`FFT size must be a power of two, not ${size}`); }
		this.size = size;
		const half = size >> 1;
		this.cos = new Float64Array(half);
		this.sin = new Float64Array(half);
		for (let k = 0; k < half; k++) {
			this.cos[k] = Math.cos(2 * Math.PI * k / size);
			this.sin[k] = Math.sin(2 * Math.PI * k / size);
		}
		const bits = Math.round(Math.log2(size));
		this.reversed = new Uint32Array(size);
		for (let i = 0; i < size; i++) {
			let r = 0;
			for (let b = 0; b < bits; b++) { r |= ((i >> b) & 1) << (bits - 1 - b); }
			this.reversed[i] = r;
		}
	}

	// Forward transform X[k] = sum x[n] e^(-2 pi i k n / N) of re/im (natural order in, natural order out), in place, not scaled
	transform(re: Float64Array, im: Float64Array): void {
		const n = this.size;
		for (let i = 0; i < n; i++) {
			const j = this.reversed[i]!;
			if (j > i) {
				const tr = re[i]!; re[i] = re[j]!; re[j] = tr;
				const ti = im[i]!; im[i] = im[j]!; im[j] = ti;
			}
		}
		this.butterflies(re, im);
	}

	// The same for data that is already in bit-reversed order (the analyser loads its window that way, saving the swaps)
	butterflies(re: Float64Array, im: Float64Array): void {
		const n = this.size;
		for (let len = 2; len <= n; len <<= 1) {
			const half = len >> 1;
			const step = n / len;
			for (let start = 0; start < n; start += len) {
				for (let j = 0, k = 0; j < half; j++, k += step) {
					const wr = this.cos[k]!;
					const wi = -this.sin[k]!; // e^(-i theta)
					const a = start + j;
					const b = a + half;
					const xr = re[b]! * wr - im[b]! * wi;
					const xi = re[b]! * wi + im[b]! * wr;
					re[b] = re[a]! - xr;
					im[b] = im[a]! - xi;
					re[a] = re[a]! + xr;
					im[a] = im[a]! + xi;
				}
			}
		}
	}
}

// The window of the Web Audio spec: w[n] = a0 - a1 cos(2 pi n / N) + a2 cos(4 pi n / N), n = 0 .. N-1, with alpha = 0.16,
// a0 = (1 - alpha) / 2, a1 = 1 / 2, a2 = alpha / 2
export const BLACKMAN_ALPHA = 0.16;

export function blackman(size: number): Float64Array {
	const a0 = (1 - BLACKMAN_ALPHA) / 2;
	const a1 = 0.5;
	const a2 = BLACKMAN_ALPHA / 2;
	const w = new Float64Array(size);
	for (let n = 0; n < size; n++) { w[n] = a0 - a1 * Math.cos(2 * Math.PI * n / size) + a2 * Math.cos(4 * Math.PI * n / size); }
	return w;
}

// One analysis step of the smoothing (4. above)
export function smoothStep(previous: number, magnitude: number, tau: number): number {
	return tau * previous + (1 - tau) * magnitude;
}

// 5. above: the level in dB of a (smoothed, scaled) magnitude; 0 gives -Infinity like getFloatFrequencyData
export function toDb(magnitude: number): number {
	return 20 * Math.log10(magnitude);
}

// Takes samples, gives dB per bin: the part of an AnalyserNode that the page needs
export class SpectrumAnalyser {
	readonly size: number; // fftSize
	readonly bins: number; // frequencyBinCount = size / 2
	readonly db: Float32Array; // the result of analyse(): level of every bin in dB (-Infinity for nothing)
	private readonly fft: Fft;
	private readonly window: Float64Array;
	private readonly ring: Float32Array; // the latest `size` samples; `next` is where the following one goes, so it is also the oldest
	private next = 0;
	private readonly re: Float64Array;
	private readonly im: Float64Array;
	private readonly smooth: Float64Array; // S[k] of the last analysis

	constructor(size: number, readonly smoothing: number) {
		this.fft = new Fft(size);
		this.size = size;
		this.bins = size >> 1;
		this.db = new Float32Array(this.bins).fill(-Infinity);
		this.window = blackman(size);
		this.ring = new Float32Array(size);
		this.re = new Float64Array(size);
		this.im = new Float64Array(size);
		this.smooth = new Float64Array(this.bins);
	}

	// All the audio and the smoothing forgotten (the strip was hidden or the stream restarted)
	reset(): void {
		this.ring.fill(0);
		this.smooth.fill(0);
		this.db.fill(-Infinity);
		this.next = 0;
	}

	// `count` frames of interleaved 16 bit samples starting at frame `start`; channels are averaged to mono (what the
	// Web Audio down-mix does for stereo)
	writeFrames(samples: Int16Array, channels: number, start: number, count: number): void {
		const ring = this.ring;
		const mask = this.size - 1;
		let at = this.next;
		let i = start * channels;
		for (let f = 0; f < count; f++) {
			let sum = 0;
			for (let c = 0; c < channels; c++) { sum += samples[i++] ?? 0; }
			ring[at] = sum / channels / 32768;
			at = (at + 1) & mask;
		}
		this.next = at;
	}

	writeZeros(count: number): void {
		const n = Math.min(count, this.size); // more than the window would only overwrite zeros with zeros
		const mask = this.size - 1;
		let at = this.next;
		for (let i = 0; i < n; i++) { this.ring[at] = 0; at = (at + 1) & mask; }
		this.next = at;
	}

	// One analysis: window, FFT, magnitude, smoothing, dB. Fills `db`. Allocates nothing.
	analyse(): void {
		const n = this.size;
		const mask = n - 1;
		const { re, im, ring, window, fft } = this;
		const reversed = fft.reversed;
		for (let i = 0; i < n; i++) {
			const j = reversed[i]!;
			re[j] = ring[(this.next + i) & mask]! * window[i]!; // the oldest sample first
			im[j] = 0;
		}
		fft.butterflies(re, im);
		const tau = this.smoothing;
		const scale = 1 / n;
		for (let k = 0; k < this.bins; k++) {
			const magnitude = Math.sqrt(re[k]! * re[k]! + im[k]! * im[k]!) * scale;
			const s = smoothStep(this.smooth[k]!, magnitude, tau);
			this.smooth[k] = s;
			this.db[k] = toDb(s);
		}
	}
}
