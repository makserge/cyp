// The maths of the spectrum analyser, all pure (no files, no timers, no sockets) so it can be tested
// with plain node (test/spectrum-math.test.ts): FFT (precomputed tables, real-input trick), log-spaced bands, automatic gain (AGC),
// bar fall-off, peak hold and the delay line for the visual offset. spectrum.ts feeds it with PCM from the FIFO.
import { BANDS, defaultSpectrumSettings } from "./spectrum-frame.js";
import type { SpectrumFrame, SpectrumSettings } from "./spectrum-frame.js";

// FFT size and hop. 2048 points at 44.1 kHz = 21.5 Hz per bin, a 46 ms window. 1024 would halve the cost but the
// bins would be 43 Hz wide, so the lowest bands (20..150 Hz) would blur together (see CHANGES-2026-11-16.md, section 8).
// The server can override it with SPECTRUM_FFT (power of two, 256..8192, see fftSizeFromEnv).
export const FFT_SIZE = 2048;
export const HOP_MS = 40; // one analysis every 40 ms = 25 frames per second at most
export const F_MIN = 20;
export const F_MAX = 20000;
const RANGE_DB = 54; // height of the display in dB
const AGC_HEADROOM_DB = 3; // the loudest band sits this far below the top, so it does not stay pegged
const AGC_MIN_REF_DB = -50; // the gain never goes above this (silence/noise is not amplified)
const AGC_ATTACK_MS = 60;
const SILENCE_DB = -90;
const TILT_DB_PER_OCTAVE = 1.5; // music falls with frequency; lifts the highs a little so they are visible

// The FFT size from an environment value: a power of two from 256 to 8192, anything else gives the default
export function fftSizeFromEnv(value: string | undefined, fallback = FFT_SIZE): number {
	if (value === undefined || !/^\d{3,4}$/.test(value.trim())) { return fallback; }
	const n = Number(value);
	return n >= 256 && n <= 8192 && (n & (n - 1)) === 0 ? n : fallback;
}

// Complex radix-2 FFT of one fixed size with everything precomputed: the bit-reversal table and the twiddle factors
// (cos/sin of -2*pi*k/n, k < n/2), so the butterflies do no trigonometry and allocate nothing.
export class ComplexFft {
	readonly rev: Uint16Array;
	private readonly cosT: Float64Array;
	private readonly sinT: Float64Array;

	constructor(readonly n: number) {
		if (n < 4 || n > 65536 || (n & (n - 1)) !== 0) { throw new Error("FFT size must be a power of two from 4 to 65536"); }
		this.rev = new Uint16Array(n);
		for (let i = 1, j = 0; i < n; i++) {
			let bit = n >> 1;
			for (; j & bit; bit >>= 1) { j ^= bit; }
			j ^= bit;
			this.rev[i] = j;
		}
		this.cosT = new Float64Array(n / 2);
		this.sinT = new Float64Array(n / 2);
		for (let k = 0; k < n / 2; k++) {
			this.cosT[k] = Math.cos(2 * Math.PI * k / n);
			this.sinT[k] = -Math.sin(2 * Math.PI * k / n);
		}
	}

	// puts the input into bit-reversed order (in place)
	permute(re: Float64Array, im: Float64Array): void {
		const rev = this.rev;
		for (let i = 1; i < this.n; i++) {
			const j = rev[i] as number;
			if (i < j) {
				const tr = re[i] as number; re[i] = re[j] as number; re[j] = tr;
				const ti = im[i] as number; im[i] = im[j] as number; im[j] = ti;
			}
		}
	}

	// the butterflies, for input that is already in bit-reversed order
	butterflies(re: Float64Array, im: Float64Array): void {
		const n = this.n;
		const cosT = this.cosT;
		const sinT = this.sinT;
		for (let i = 0; i < n; i += 2) { // length 2: the twiddle is 1
			const b = i + 1;
			const xr = re[b] as number;
			const xi = im[b] as number;
			re[b] = (re[i] as number) - xr;
			im[b] = (im[i] as number) - xi;
			re[i] = (re[i] as number) + xr;
			im[i] = (im[i] as number) + xi;
		}
		for (let i = 0; i < n; i += 4) { // length 4: the twiddles are 1 and -i
			const b0 = i + 2;
			const b1 = i + 3;
			const a1 = i + 1;
			let xr = re[b0] as number;
			let xi = im[b0] as number;
			re[b0] = (re[i] as number) - xr;
			im[b0] = (im[i] as number) - xi;
			re[i] = (re[i] as number) + xr;
			im[i] = (im[i] as number) + xi;
			xr = im[b1] as number; // (re + i*im) * -i = im - i*re
			xi = -(re[b1] as number);
			re[b1] = (re[a1] as number) - xr;
			im[b1] = (im[a1] as number) - xi;
			re[a1] = (re[a1] as number) + xr;
			im[a1] = (im[a1] as number) + xi;
		}
		for (let len = 8; len <= n; len <<= 1) {
			const half = len >> 1;
			const step = n / len;
			for (let i = 0; i < n; i += len) {
				for (let k = 0, t = 0; k < half; k++, t += step) {
					const a = i + k;
					const b = a + half;
					const wr = cosT[t] as number;
					const wi = sinT[t] as number;
					const br = re[b] as number;
					const bi = im[b] as number;
					const xr = br * wr - bi * wi;
					const xi = br * wi + bi * wr;
					const ar = re[a] as number;
					const ai = im[a] as number;
					re[b] = ar - xr;
					im[b] = ai - xi;
					re[a] = ar + xr;
					im[a] = ai + xi;
				}
			}
		}
	}
}

const plans = new Map<number, ComplexFft>();
function planFor(n: number): ComplexFft {
	let plan = plans.get(n);
	if (!plan) { plan = new ComplexFft(n); plans.set(n, plan); }
	return plan;
}

// In-place radix-2 FFT. re and im must have the same power-of-two length (the plan for each size is made once)
export function fft(re: Float64Array, im: Float64Array): void {
	const plan = planFor(re.length);
	plan.permute(re, im);
	plan.butterflies(re, im);
}

// Power spectrum of n real samples with ONE complex FFT of n/2 points: the even samples are the real and the odd
// ones the imaginary part, and a post-processing step separates the two spectra. About half the work of a
// complex FFT of n points. The windowed input is written straight into bit-reversed order (load), so there is no
// separate copy, permutation or modulo step.
export class RealFft {
	readonly m: number; // complex points = n / 2
	readonly re: Float64Array;
	readonly im: Float64Array;
	private readonly plan: ComplexFft;
	private readonly wr: Float64Array; // cos(2*pi*k/n), k = 0..m
	private readonly wi: Float64Array; // -sin(2*pi*k/n)

	constructor(readonly n: number) {
		this.m = n / 2;
		this.plan = planFor(this.m);
		this.re = new Float64Array(this.m);
		this.im = new Float64Array(this.m);
		this.wr = new Float64Array(this.m + 1);
		this.wi = new Float64Array(this.m + 1);
		for (let k = 0; k <= this.m; k++) {
			this.wr[k] = Math.cos(2 * Math.PI * k / n);
			this.wi[k] = -Math.sin(2 * Math.PI * k / n);
		}
	}

	// takes n values from ring (a ring of the same power-of-two length, the oldest value at `start`), multiplied by window
	load(ring: Float64Array, start: number, window: Float64Array): void {
		const m = this.m;
		const mask = this.n - 1;
		const rev = this.plan.rev;
		const re = this.re;
		const im = this.im;
		if (start === 0) {
			for (let k = 0, i = 0; k < m; k++, i += 2) {
				const j = rev[k] as number;
				re[j] = (ring[i] as number) * (window[i] as number);
				im[j] = (ring[i + 1] as number) * (window[i + 1] as number);
			}
		} else {
			for (let k = 0, i = start; k < m; k++, i += 2) {
				const j = rev[k] as number;
				re[j] = (ring[i & mask] as number) * (window[2 * k] as number);
				im[j] = (ring[(i + 1) & mask] as number) * (window[2 * k + 1] as number);
			}
		}
	}

	// after load(): |X[k]|^2 * scale for k = 0..n/2 into out (length n/2 + 1)
	power(out: Float64Array, scale: number): void {
		this.plan.butterflies(this.re, this.im);
		const m = this.m;
		const re = this.re;
		const im = this.im;
		const wr = this.wr;
		const wi = this.wi;
		for (let k = 0; k <= m; k++) {
			const k1 = k === m ? 0 : k;
			const k2 = k === 0 ? 0 : m - k;
			const zr = re[k1] as number;
			const zi = im[k1] as number;
			const yr = re[k2] as number;
			const yi = im[k2] as number;
			const er = (zr + yr) * 0.5;
			const ei = (zi - yi) * 0.5;
			const or = (zi + yi) * 0.5;
			const oi = (yr - zr) * 0.5;
			const c = wr[k] as number;
			const s = wi[k] as number;
			const xr = er + c * or - s * oi;
			const xi = ei + c * oi + s * or;
			out[k] = (xr * xr + xi * xi) * scale;
		}
	}
}

export function hann(size: number): Float64Array {
	const w = new Float64Array(size);
	for (let i = 0; i < size; i++) { w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / size); }
	return w;
}

// n+1 edges, log-spaced from fMin to fMax
export function bandEdges(n = BANDS, fMin = F_MIN, fMax = F_MAX): number[] {
	const edges: number[] = [];
	for (let i = 0; i <= n; i++) { edges.push(fMin * Math.pow(fMax / fMin, i / n)); }
	return edges;
}

// Power of each band from the power of the FFT bins (bin k covers k*bw +- bw/2). The power density is taken as
// constant inside a bin and integrated over the band, so narrow low bands (narrower than a bin) get
// their share of the bin they are in, and the sum over the bands does not depend on the band layout.
// The bin ranges and weights are computed once (constructor); apply() is a few multiply-adds per band.
export class BandMap {
	readonly bands: number;
	private readonly first: Int32Array;
	private readonly end: Int32Array; // one past the last bin of the band, indexes into weights
	private readonly weights: Float64Array; // all bands one after the other
	private readonly offset: Int32Array; // start of the band in weights

	constructor(bins: number, sampleRate: number, edges: number[]) {
		const bw = sampleRate / ((bins - 1) * 2);
		this.bands = edges.length - 1;
		this.first = new Int32Array(this.bands);
		this.end = new Int32Array(this.bands);
		this.offset = new Int32Array(this.bands);
		const w: number[] = [];
		for (let b = 0; b < this.bands; b++) {
			const lo = edges[b] as number;
			const hi = edges[b + 1] as number;
			const first = Math.max(0, Math.floor(lo / bw - 0.5));
			const last = Math.min(bins - 1, Math.ceil(hi / bw + 0.5));
			this.first[b] = first;
			this.offset[b] = w.length;
			for (let k = first; k <= last; k++) {
				const overlap = Math.min(hi, (k + 0.5) * bw) - Math.max(lo, (k - 0.5) * bw);
				w.push(overlap > 0 ? overlap / bw : 0);
			}
			this.end[b] = w.length;
		}
		this.weights = Float64Array.from(w);
	}

	apply(binPower: ArrayLike<number>, out: Float64Array): void {
		for (let b = 0; b < this.bands; b++) {
			let k = this.first[b] as number;
			let sum = 0;
			for (let i = this.offset[b] as number, e = this.end[b] as number; i < e; i++, k++) {
				sum += (binPower[k] as number) * (this.weights[i] as number);
			}
			out[b] = sum;
		}
	}
}

export function bandPowers(binPower: ArrayLike<number>, sampleRate: number, edges: number[]): Float64Array {
	const out = new Float64Array(edges.length - 1);
	new BandMap(binPower.length, sampleRate, edges).apply(binPower, out);
	return out;
}

export function toDb(power: number): number {
	return power > 1e-12 ? Math.max(SILENCE_DB, 10 * Math.log10(power)) : SILENCE_DB;
}

// Automatic gain: `ref` is the dB value of the top of the display. It rises at once-ish (attack) to the loudest
// band and falls slowly (release), so loud and quiet tracks both use the whole height.
export interface Agc {
	ref: number;
}

export function agcStep(agc: Agc, loudestDb: number, dtMs: number, releaseMs: number): void {
	const target = Math.max(loudestDb + AGC_HEADROOM_DB, AGC_MIN_REF_DB);
	const tau = target > agc.ref ? AGC_ATTACK_MS : releaseMs;
	agc.ref += (target - agc.ref) * (1 - Math.exp(-dtMs / tau));
}

// 0..1 of the display height for a band level in dB
export function levelOf(db: number, refDb: number): number {
	return Math.min(1, Math.max(0, (db - (refDb - RANGE_DB)) / RANGE_DB));
}

// Bars and peak markers for one set of bands. Time is passed in, never read
export class BarState {
	readonly level: Float64Array;
	readonly peak: Float64Array;
	readonly holdLeftMs: Float64Array;

	constructor(readonly bands: number) {
		this.level = new Float64Array(bands);
		this.peak = new Float64Array(bands);
		this.holdLeftMs = new Float64Array(bands);
	}

	// raw: 0..1 per band now. Bars jump up at once and fall at barFallPerSec; a peak marker follows the bar up,
	// stays for peakHoldMs, then falls at peakFallPerSec (never below the bar)
	step(raw: ArrayLike<number>, dtMs: number, s: Pick<SpectrumSettings, "barFallPerSec" | "peakHoldMs" | "peakFallPerSec">): void {
		const dt = dtMs / 1000;
		for (let i = 0; i < this.bands; i++) {
			const r = raw[i] as number;
			const fallen = (this.level[i] as number) - s.barFallPerSec * dt;
			this.level[i] = Math.max(r, fallen, 0);

			if ((this.level[i] as number) >= (this.peak[i] as number)) {
				this.peak[i] = this.level[i] as number;
				this.holdLeftMs[i] = s.peakHoldMs;
			} else if ((this.holdLeftMs[i] as number) > 0) {
				this.holdLeftMs[i] = (this.holdLeftMs[i] as number) - dtMs;
			} else {
				this.peak[i] = Math.max(this.level[i] as number, (this.peak[i] as number) - s.peakFallPerSec * dt);
			}
		}
	}

	// segments lit per band and the segment of the peak marker (0 = none)
	quantize(segments: number): { heights: Uint8Array; peaks: Uint8Array } {
		const heights = new Uint8Array(this.bands);
		const peaks = new Uint8Array(this.bands);
		for (let i = 0; i < this.bands; i++) {
			const h = Math.round((this.level[i] as number) * segments);
			heights[i] = h;
			const p = Math.round((this.peak[i] as number) * segments);
			peaks[i] = p > h ? p : 0; // a peak marker inside the bar would not be seen
		}
		return { heights, peaks };
	}

	reset(): void {
		this.level.fill(0);
		this.peak.fill(0);
		this.holdLeftMs.fill(0);
	}
}

// Mono PCM in, finished frames out. At most ONE frame per push: when a push carries several hops of audio (the loop
// was late) only the newest window is analysed, and the bar/AGC dynamics get the elapsed audio time as dt, so catching
// up never causes a burst of work or of frames. A hop is HOP_MS (40 ms) of audio.
export class SpectrumEngine {
	settings: SpectrumSettings = defaultSpectrumSettings();
	readonly hopSamples: number;
	readonly edges: number[];
	readonly bars = new BarState(BANDS);
	readonly agc: Agc = { ref: AGC_MIN_REF_DB };

	private readonly size: number;
	private readonly mask: number;
	private readonly ring: Float64Array;
	private readonly window: Float64Array;
	private readonly rfft: RealFft;
	private readonly bandMap: BandMap;
	private readonly binPower: Float64Array;
	private readonly bandPower = new Float64Array(BANDS);
	private readonly dbs = new Float64Array(BANDS);
	private readonly raw = new Float64Array(BANDS);
	private readonly tilt: Float64Array;
	private readonly norm: number;
	private pos = 0; // next write position in the ring (0..size-1); the oldest sample of a window is at pos
	private sinceHop = 0; // samples since the last analysis (can be a part of a hop)

	constructor(readonly sampleRate = 44100, readonly hopMs = HOP_MS, fftSize = FFT_SIZE) {
		this.size = fftSize;
		this.mask = fftSize - 1;
		this.hopSamples = Math.max(1, Math.round(sampleRate * hopMs / 1000));
		this.ring = new Float64Array(fftSize);
		this.window = hann(fftSize);
		this.rfft = new RealFft(fftSize);
		this.binPower = new Float64Array(fftSize / 2 + 1);
		this.edges = bandEdges();
		this.bandMap = new BandMap(fftSize / 2 + 1, sampleRate, this.edges);
		let windowSum = 0;
		for (let i = 0; i < fftSize; i++) { windowSum += this.window[i] as number; }
		// amplitude of a full-scale sine = 1 -> power 1 (0 dB) in the bin
		this.norm = (2 / windowSum) * (2 / windowSum);
		this.tilt = new Float64Array(BANDS);
		for (let b = 0; b < BANDS; b++) {
			const centre = Math.sqrt((this.edges[b] as number) * (this.edges[b + 1] as number));
			this.tilt[b] = TILT_DB_PER_OCTAVE * Math.log2(centre / 1000);
		}
	}

	get fftSize(): number { return this.size; }

	// samples of audio still needed until the next analysis is due
	get samplesUntilHop(): number { return Math.max(0, this.hopSamples - this.sinceHop); }

	setSettings(s: SpectrumSettings): void { this.settings = s; }

	reset(): void {
		this.ring.fill(0);
		this.pos = 0;
		this.sinceHop = 0;
		this.bars.reset();
		this.agc.ref = AGC_MIN_REF_DB;
	}

	// Adds samples (-1..1). `skipped` is the number of samples that came BEFORE these and were thrown away by the
	// caller (they count as elapsed time). Returns the frame of the newest window, or null if less than a hop has passed
	push(samples: ArrayLike<number>, skipped = 0): SpectrumFrame | null {
		// only the last `size` samples can matter
		const from = Math.max(0, samples.length - this.size);
		let p = this.pos;
		const ring = this.ring;
		const mask = this.mask;
		for (let i = from; i < samples.length; i++) {
			ring[p] = samples[i] as number;
			p = (p + 1) & mask;
		}
		this.pos = p;
		return this.advance(samples.length + skipped);
	}

	// `count` samples of silence (the bars fall to zero)
	pushSilence(count: number): SpectrumFrame | null {
		const n = Math.min(count, this.size);
		let p = this.pos;
		for (let i = 0; i < n; i++) {
			this.ring[p] = 0;
			p = (p + 1) & this.mask;
		}
		this.pos = p;
		return this.advance(count);
	}

	private advance(elapsed: number): SpectrumFrame | null {
		this.sinceHop += elapsed;
		if (this.sinceHop < this.hopSamples) { return null; }
		const hops = Math.floor(this.sinceHop / this.hopSamples);
		this.sinceHop -= hops * this.hopSamples;
		return this.analyse(hops * this.hopSamples * 1000 / this.sampleRate);
	}

	private analyse(dtMs: number): SpectrumFrame {
		this.rfft.load(this.ring, this.pos, this.window);
		this.rfft.power(this.binPower, this.norm);
		this.bandMap.apply(this.binPower, this.bandPower);

		const s = this.settings;
		const dbs = this.dbs;
		let loudest = SILENCE_DB;
		for (let b = 0; b < BANDS; b++) {
			const db = toDb(this.bandPower[b] as number) + (this.tilt[b] as number);
			dbs[b] = db;
			if (db > loudest) { loudest = db; }
		}

		if (s.agc) { agcStep(this.agc, loudest, dtMs, s.agcReleaseMs); }
		const ref = s.agc ? this.agc.ref : 0;
		const raw = this.raw;
		if (loudest > SILENCE_DB + 10) {
			for (let b = 0; b < BANDS; b++) { raw[b] = levelOf(dbs[b] as number, ref); }
		} else {
			raw.fill(0);
		}
		this.bars.step(raw, dtMs, s);

		const { heights, peaks } = this.bars.quantize(s.segments);
		return { time: 0, segments: s.segments, heights, peaks };
	}
}

// Holds frames back for the visual offset. A frame becomes visible when it is `delayMs` old.
// The delay can only hold the picture back (the audio of the FIFO comes before the sound), never bring it forward,
// so a negative offset acts like 0.
export class DelayLine {
	private frames: { at: number; frame: SpectrumFrame }[] = [];

	push(frame: SpectrumFrame, nowMs: number): void {
		this.frames.push({ at: nowMs, frame });
		if (this.frames.length > 200) { this.frames.shift(); }
	}

	// The newest frame that is old enough, or null if none is (yet). Older ones are dropped.
	take(nowMs: number, delayMs: number): SpectrumFrame | null {
		const delay = Math.max(0, delayMs);
		let index = -1;
		for (let i = 0; i < this.frames.length; i++) {
			if (nowMs - (this.frames[i] as { at: number }).at >= delay) { index = i; } else { break; }
		}
		if (index < 0) { return null; }
		const item = this.frames[index] as { at: number; frame: SpectrumFrame };
		this.frames = this.frames.slice(index + 1);
		return item.frame;
	}

	clear(): void { this.frames = []; }
	get length(): number { return this.frames.length; }
}

// Interleaved signed 16-bit little-endian stereo PCM to mono samples -1..1. A trailing partial sample frame
// is returned as `rest` for the next call.
export function pcm16StereoToMono(bytes: Uint8Array, previousRest: Uint8Array = new Uint8Array(0)): { samples: Float32Array; rest: Uint8Array } {
	let data = bytes;
	if (previousRest.length > 0) {
		data = new Uint8Array(previousRest.length + bytes.length);
		data.set(previousRest, 0);
		data.set(bytes, previousRest.length);
	}
	const frames = Math.floor(data.length / 4);
	const samples = new Float32Array(frames);
	for (let i = 0; i < frames; i++) {
		const o = i * 4;
		const l = (((data[o] as number) | ((data[o + 1] as number) << 8)) << 16) >> 16;
		const r = (((data[o + 2] as number) | ((data[o + 3] as number) << 8)) << 16) >> 16;
		samples[i] = (l + r) / 65536;
	}
	return { samples, rest: data.slice(frames * 4) };
}

// The same conversion without allocations: converts `frames` whole sample frames that start at bytes[offset] into
// out[0..frames-1] (out must be at least that long)
export function pcm16StereoToMonoInto(out: Float32Array, bytes: Uint8Array, offset: number, frames: number): void {
	for (let i = 0, o = offset; i < frames; i++, o += 4) {
		const l = (((bytes[o] as number) | ((bytes[o + 1] as number) << 8)) << 16) >> 16;
		const r = (((bytes[o + 2] as number) | ((bytes[o + 3] as number) << 8)) << 16) >> 16;
		out[i] = (l + r) / 65536;
	}
}

// V8 starts every function in the interpreter and optimises it after some hundreds of calls; on a slow 1-core board
// the first ~100 analyses cost 50..150 ms each (measured on a LicheeRV Nano) instead of about 1.5 ms. warmUp() returns a
// step function that does one analysis of a throw-away engine (same sizes, so the same code gets optimised) per call and
// returns false when it is done; spectrum.ts runs the steps in the background shortly after the start, with a pause
// between them, so that this happens before anybody looks at the analyser. Nothing here touches the real engine.
export function warmUp(sampleRate = 44100, fftSize = FFT_SIZE, steps = 120): () => boolean {
	const engine = new SpectrumEngine(sampleRate, HOP_MS, fftSize);
	const block = new Float32Array(engine.hopSamples);
	let seed = 12345;
	let phase = 0;
	let left = steps;
	return () => {
		if (left <= 0) { return false; }
		left--;
		for (let i = 0; i < block.length; i++) {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			block[i] = 0.3 * Math.sin(phase * 0.05) + 0.2 * Math.sin(phase * 0.31) + (seed / 0x7fffffff - 0.5) * 0.1;
			phase++;
		}
		engine.push(block);
		return left > 0;
	};
}

// Keeps the newest `windowFrames` sample frames of a byte stream of interleaved 16-bit stereo PCM and nothing else, so the
// work (and the memory) does not grow when much more arrives than one window (the loop was late). Bytes of a sample frame
// that is not complete yet wait for the next call. No allocations after the constructor.
export class PcmTail {
	private readonly cap: number;
	private readonly tail: Uint8Array;
	private readonly mono: Float32Array;
	private len = 0;
	private pos = 0; // stream position of the end of the tail
	private pending = 0; // bytes appended since the last take()

	constructor(readonly windowFrames: number) {
		this.cap = windowFrames * 4 + 4;
		this.tail = new Uint8Array(this.cap);
		this.mono = new Float32Array(windowFrames + 1);
	}

	get pendingFrames(): number { return this.pending >> 2; }

	append(bytes: Uint8Array, n: number): void {
		this.pos += n;
		this.pending += n;
		if (n >= this.cap) {
			this.tail.set(bytes.subarray(n - this.cap, n), 0);
			this.len = this.cap;
			return;
		}
		if (this.len + n > this.cap) {
			const drop = this.len + n - this.cap;
			this.tail.copyWithin(0, drop, this.len);
			this.len -= drop;
		}
		this.tail.set(bytes.subarray(0, n), this.len);
		this.len += n;
	}

	// The newest whole sample frames as mono (a view that is valid until the next take) and how many frames came before
	// them since the last take (thrown away, or the part of the stream before the first complete frame)
	take(): { samples: Float32Array; skipped: number } {
		const skipHead = (4 - ((this.pos - this.len) & 3)) & 3; // the tail may start inside a sample frame
		const frames = Math.max(0, (this.len - skipHead) >> 2);
		pcm16StereoToMonoInto(this.mono, this.tail, skipHead, frames);
		const used = skipHead + frames * 4;
		this.tail.copyWithin(0, used, this.len);
		this.len -= used;
		const elapsed = this.pending >> 2; // all that was read, also what was thrown away
		this.pending -= elapsed * 4;
		return { samples: this.mono.subarray(0, frames), skipped: Math.max(0, elapsed - frames) };
	}

	reset(): void {
		this.len = 0;
		this.pos = 0;
		this.pending = 0;
	}
}
