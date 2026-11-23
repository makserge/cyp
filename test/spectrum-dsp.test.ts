// The spectrum analyser without Web Audio: FFT, Blackman window, magnitude scale, smoothing, dB and the playout feed (app/js/spectrum-dsp.ts,
// spectrum-playout.ts). Every expected number is derived here by formula (the Web Audio spec's definitions), not copied
// from the code under test. The band table, LED layout and peak tests of the picture are in spectrum-bars.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BLACKMAN_ALPHA, Fft, SpectrumAnalyser, blackman, smoothStep, toDb } from "../app/js/spectrum-dsp.js";
import { Playout, PlayoutFeed } from "../app/js/spectrum-playout.js";
import { SPECTRUM_OPTIONS } from "../app/js/spectrum-preset.js";

const RATE = 44100;
const SIZE = 4096;
const A0 = (1 - BLACKMAN_ALPHA) / 2; // 0.42
const A1 = 0.5;
const A2 = BLACKMAN_ALPHA / 2; // 0.08
const near = (actual: number, expected: number, tolerance: number, what = "") => assert.ok(Math.abs(actual - expected) <= tolerance, `${what} ${actual} vs ${expected} (tolerance ${tolerance})`);
const dB = (x: number) => 20 * Math.log10(x);

// a small deterministic generator (numbers in -1..1)
function random(seed: number): () => number {
	let s = seed >>> 0;
	return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2147483648 - 1; };
}

// 16 bit mono samples of A * sin(2 pi cycles n / size): `cycles` per `size` samples
function tone(cycles: number, size: number, amplitude: number, frames = size): Int16Array {
	return Int16Array.from({ length: frames }, (_, n) => Math.round(amplitude * 32768 * Math.sin(2 * Math.PI * cycles * n / size)));
}

function analyse(samples: Int16Array, smoothing = 0, size = SIZE): SpectrumAnalyser {
	const a = new SpectrumAnalyser(size, smoothing);
	a.writeFrames(samples, 1, 0, samples.length);
	a.analyse();
	return a;
}

// --- FFT ---

test("FFT equals the textbook DFT (sizes 2, 8 and 64, random data)", () => {
	for (const n of [2, 8, 64]) {
		const next = random(n);
		const re = Float64Array.from({ length: n }, next);
		const im = Float64Array.from({ length: n }, next);
		const expectRe = new Float64Array(n);
		const expectIm = new Float64Array(n);
		for (let k = 0; k < n; k++) {
			for (let t = 0; t < n; t++) {
				const angle = -2 * Math.PI * k * t / n;
				expectRe[k] = expectRe[k]! + re[t]! * Math.cos(angle) - im[t]! * Math.sin(angle);
				expectIm[k] = expectIm[k]! + re[t]! * Math.sin(angle) + im[t]! * Math.cos(angle);
			}
		}
		new Fft(n).transform(re, im);
		for (let k = 0; k < n; k++) { near(re[k]!, expectRe[k]!, 1e-9, `re[${k}] of ${n}`); near(im[k]!, expectIm[k]!, 1e-9, `im[${k}] of ${n}`); }
	}
});

test("FFT: an impulse is flat, a constant is one line at 0, sizes that are not powers of two are refused", () => {
	const n = 16;
	const re = new Float64Array(n); const im = new Float64Array(n);
	re[0] = 1;
	new Fft(n).transform(re, im);
	for (let k = 0; k < n; k++) { near(re[k]!, 1, 1e-12); near(im[k]!, 0, 1e-12); }
	const c = new Float64Array(n).fill(3); const z = new Float64Array(n);
	new Fft(n).transform(c, z);
	near(c[0]!, 3 * n, 1e-12);
	for (let k = 1; k < n; k++) { near(c[k]!, 0, 1e-12); near(z[k]!, 0, 1e-12); }
	for (const bad of [0, 1, 3, 12, 4097]) { assert.throws(() => new Fft(bad), /power of two/, String(bad)); }
});

test("FFT: bit-reversed input through butterflies() gives the same result as transform()", () => {
	const fft = new Fft(32);
	const next = random(7);
	const a = Float64Array.from({ length: 32 }, next); const ai = new Float64Array(32);
	const b = new Float64Array(32); const bi = new Float64Array(32);
	a.forEach((v, i) => { b[fft.reversed[i]!] = v; });
	fft.transform(a, ai);
	fft.butterflies(b, bi);
	for (let k = 0; k < 32; k++) { near(b[k]!, a[k]!, 1e-12); near(bi[k]!, ai[k]!, 1e-12); }
});

test("Parseval: the energy of the spectrum is the energy of the (windowed) signal (sum |X|^2 = sum x^2 / N with X = FFT / N)", () => {
	const n = 1024;
	const next = random(99);
	const w = blackman(n);
	const x = Float64Array.from({ length: n }, (_, i) => next() * w[i]!);
	const energy = x.reduce((s, v) => s + v * v, 0);
	const re = Float64Array.from(x); const im = new Float64Array(n);
	new Fft(n).transform(re, im);
	let spectrum = 0;
	for (let k = 0; k < n; k++) { spectrum += (re[k]! * re[k]! + im[k]! * im[k]!) / (n * n); }
	near(spectrum, energy / n, 1e-12 * energy);
});

test("Parseval on the analyser's own output: a signal made of a few lines (no DC, no Nyquist) keeps its energy in the dB bins", () => {
	const n = 2048;
	const cycles = [12, 77, 300, 901];
	const amp = [0.3, 0.2, 0.1, 0.25];
	const samples = Int16Array.from({ length: n }, (_, i) => Math.round(32768 * cycles.reduce((s, c, j) => s + amp[j]! * Math.sin(2 * Math.PI * c * i / n + j), 0)));
	const a = analyse(samples, 0, n);
	// all of the energy sits in bins 1 .. n/2-1 and each of them stands for its mirror image too (factor 2)
	let fromDb = 0;
	for (let k = 0; k < a.bins; k++) { fromDb += 2 * (10 ** (a.db[k]! / 20)) ** 2; }
	const w = blackman(n);
	const windowed = samples.reduce((s, v, i) => s + (v / 32768 * w[i]!) ** 2, 0);
	near(fromDb / (windowed / n), 1, 1e-4, "energy ratio");
});

// --- window ---

test("Blackman window: the formula of the Web Audio spec (alpha 0.16)", () => {
	const n = 64;
	const w = blackman(n);
	near(A0, 0.42, 1e-15); near(A2, 0.08, 1e-15);
	near(w[0]!, 0, 1e-15); // 0.42 - 0.5 + 0.08
	near(w[n / 2]!, 1, 1e-15); // 0.42 + 0.5 + 0.08
	for (let i = 1; i < n; i++) { near(w[i]!, w[n - i]!, 1e-14, `symmetry ${i}`); }
	near(w[8]!, A0 - A1 * Math.cos(2 * Math.PI * 8 / n) + A2 * Math.cos(4 * Math.PI * 8 / n), 1e-15);
	near(w.reduce((s, v) => s + v, 0), A0 * n, 1e-12); // the mean of the window is a0
});

// --- scale: a sine that sits exactly on a bin ---

test("a sine on bin 100 (amplitude 0.5): the bin is A/2 * a0 = 0.105 (-19.58 dB), the neighbours follow the window's spectrum", () => {
	const k0 = 100;
	const a = analyse(tone(k0, SIZE, 0.5));
	// |X[k0 + m]| = A/2 * |W[m]| with W[0] = a0, W[+-1] = a1/2, W[+-2] = a2/2, nothing beyond
	near(a.db[k0]!, dB(0.5 / 2 * A0), 0.01, "bin 100");
	near(a.db[k0 - 1]!, dB(0.5 / 2 * A1 / 2), 0.01, "bin 99");
	near(a.db[k0 + 1]!, dB(0.5 / 2 * A1 / 2), 0.01, "bin 101");
	near(a.db[k0 - 2]!, dB(0.5 / 2 * A2 / 2), 0.05, "bin 98");
	near(a.db[k0 + 2]!, dB(0.5 / 2 * A2 / 2), 0.05, "bin 102");
	for (const k of [0, 50, 97, 103, 104, 500, 2047]) { assert.ok(a.db[k]! < -90, `bin ${k} is ${a.db[k]} dB`); } // sixteen bit rounding noise only
	assert.equal(a.bins, 2048);
});

test("the level scales with the amplitude: half the amplitude is 6.02 dB less", () => {
	const loud = analyse(tone(300, SIZE, 0.5)).db[300]!;
	const quiet = analyse(tone(300, SIZE, 0.25)).db[300]!;
	near(loud - quiet, 20 * Math.log10(2), 0.01);
});

test("full scale sine: 0 dBFS reads about -13.5 dB (A/2 * 0.42)", () => {
	near(analyse(tone(200, SIZE, 0.99997)).db[200]!, dB(0.5 * A0), 0.01);
});

test("a tone between two bins lands in the nearest bin, and the frequency of that bin is within half a bin of the tone", () => {
	const hz = 1000;
	const cycles = hz * SIZE / RATE; // 92.88
	const a = analyse(tone(cycles, SIZE, 0.5));
	let best = 0;
	for (let k = 1; k < a.bins; k++) { if (a.db[k]! > a.db[best]!) { best = k; } }
	assert.equal(best, 93);
	near(best * RATE / SIZE, hz, RATE / SIZE / 2);
});

test("stereo is averaged to mono; opposite channels cancel", () => {
	const mono = tone(120, SIZE, 0.4);
	const stereo = Int16Array.from({ length: SIZE * 2 }, (_, i) => mono[i >> 1]!);
	const a = new SpectrumAnalyser(SIZE, 0);
	a.writeFrames(stereo, 2, 0, SIZE);
	a.analyse();
	near(a.db[120]!, analyse(mono).db[120]!, 1e-5);
	const opposite = Int16Array.from({ length: SIZE * 2 }, (_, i) => (i & 1 ? -1 : 1) * mono[i >> 1]!);
	const b = new SpectrumAnalyser(SIZE, 0);
	b.writeFrames(opposite, 2, 0, SIZE);
	b.analyse();
	assert.ok(b.db.every(v => v == -Infinity));
});

test("the analyser looks at the latest `size` samples: older audio has scrolled out", () => {
	const a = new SpectrumAnalyser(1024, 0);
	const old = tone(50, 1024, 0.5, 1500);
	const recent = tone(200, 1024, 0.5);
	a.writeFrames(old, 1, 0, old.length); // wraps the ring
	a.writeFrames(recent, 1, 0, recent.length);
	a.analyse();
	near(a.db[200]!, dB(0.5 / 2 * A0), 0.01);
	assert.ok(a.db[50]! < -90);
	// and a write that starts in the middle of an array
	const b = new SpectrumAnalyser(1024, 0);
	const both = Int16Array.from([...old.subarray(0, 300), ...recent]);
	b.writeFrames(both, 1, 300, 1024);
	b.analyse();
	near(b.db[200]!, a.db[200]!, 1e-9);
});

test("writeZeros pushes the audio out; reset forgets it and the smoothing", () => {
	const a = analyse(tone(100, SIZE, 0.5));
	a.writeZeros(SIZE + 17);
	a.analyse();
	assert.ok(a.db.every(v => v == -Infinity));
	const b = analyse(tone(100, SIZE, 0.5));
	b.reset();
	assert.ok(b.db.every(v => v == -Infinity));
	b.analyse();
	assert.ok(b.db.every(v => v == -Infinity));
});

// --- smoothing ---

test("smoothing: S = tau * S_previous + (1 - tau) * |X|, per analysis (the Web Audio smoothingTimeConstant)", () => {
	assert.equal(smoothStep(0.5, 0.1, 0), 0.1);
	assert.equal(smoothStep(0.5, 0.1, 1), 0.5);
	near(smoothStep(0.5, 0.1, 0.7), 0.7 * 0.5 + 0.3 * 0.1, 1e-15);
	const tau = 0.7;
	const magnitude = 0.5 / 2 * A0;
	const a = new SpectrumAnalyser(SIZE, tau);
	const samples = tone(100, SIZE, 0.5);
	a.writeFrames(samples, 1, 0, SIZE);
	for (let n = 1; n <= 8; n++) {
		a.analyse();
		// the signal is the same every time, so S_n = (1 - tau^n) * |X|
		near(a.db[100]!, dB((1 - tau ** n) * magnitude), 0.01, `after ${n} analyses`);
	}
});

test("smoothing: after the signal stops, the level falls by 20 log10(tau) = -3.10 dB per analysis", () => {
	const tau = 0.7;
	const a = new SpectrumAnalyser(SIZE, tau);
	a.writeFrames(tone(100, SIZE, 0.5), 1, 0, SIZE);
	for (let i = 0; i < 60; i++) { a.analyse(); } // settled
	const settled = a.db[100]!;
	near(settled, dB(0.5 / 2 * A0), 0.01);
	a.writeZeros(SIZE);
	for (let n = 1; n <= 6; n++) {
		a.analyse();
		near(a.db[100]!, settled + n * dB(tau), 0.01, `${n} analyses of silence`);
	}
});

// --- dB mapping ---

test("dB of a magnitude, and the display range -85 .. -25 dB of the preset", () => {
	assert.equal(toDb(1), 0);
	near(toDb(0.1), -20, 1e-12);
	near(toDb(10 ** (-55 / 20)), -55, 1e-12);
	assert.equal(toDb(0), -Infinity);
	assert.equal(SPECTRUM_OPTIONS.floorDb, -85);
	assert.equal(SPECTRUM_OPTIONS.ceilingDb, -25);
});

// --- playout: the page clock replaces the audio context ---

class Sink {
	constructor(readonly size = 100) {}
	stream: number[] = [];
	zeros = 0;
	writeFrames(samples: Int16Array, channels: number, start: number, count: number) { for (let f = 0; f < count; f++) { this.stream.push(samples[(start + f) * channels]!); } }
	writeZeros(count: number) { this.zeros += count; for (let i = 0; i < count; i++) { this.stream.push(0); } }
}
const allZero = (a: readonly number[]): boolean => a.every(v => v === 0);
const ramp = (from: number, n: number) => Int16Array.from({ length: n }, (_, i) => from + i);

test("feed: the first chunk is heard JITTER_MS after it arrived, the stream before it is silence, chunks follow back to back", () => {
	const sink = new Sink();
	const feed = new PlayoutFeed(sink, 1000); // 1000 Hz: one sample a millisecond
	const playout = new Playout();
	feed.advance(10); // starts the clock
	const first = playout.place(10, 0.04, 1);
	feed.add(first.at, ramp(1, 40), 1);
	feed.add(playout.place(10.04, 0.04, 2).at, ramp(101, 40), 1);
	// advance in uneven steps, as frames do
	for (const t of [10.007, 10.0305, 10.061, 10.09, 10.1, 10.13, 10.2]) { feed.advance(t); }
	assert.equal(sink.stream.length, 200); // 10.0 .. 10.2 s at 1 kHz
	assert.deepEqual(sink.stream.slice(0, 60), new Array(60).fill(0)); // the 60 ms buffer
	assert.deepEqual(sink.stream.slice(60, 100), Array.from(ramp(1, 40)));
	assert.deepEqual(sink.stream.slice(100, 140), Array.from(ramp(101, 40)));
	assert.deepEqual(sink.stream.slice(140), new Array(60).fill(0));
	assert.equal(feed.queued, 0);
});

test("feed: an underrun leaves silence for exactly the gap; the chunk after it again waits for the buffer", () => {
	const sink = new Sink(1000);
	const feed = new PlayoutFeed(sink, 1000);
	const playout = new Playout();
	feed.advance(10);
	feed.add(playout.place(10, 0.04, 1).at, ramp(1, 40), 1); // 10.06 .. 10.10
	feed.advance(10.4);
	feed.add(playout.place(10.4, 0.04, 2).at, ramp(500, 40), 1); // restarts at 10.46
	feed.advance(10.6);
	assert.equal(sink.stream.length, 600);
	assert.deepEqual(sink.stream.slice(60, 100), Array.from(ramp(1, 40)));
	assert.ok(allZero(sink.stream.slice(100, 460)));
	assert.deepEqual(sink.stream.slice(460, 500), Array.from(ramp(500, 40)));
});

test("feed: a chunk is delivered in pieces when frames fall in the middle of it, without loss or repeat", () => {
	const sink = new Sink();
	const feed = new PlayoutFeed(sink, 1000);
	feed.advance(0);
	feed.add(0, ramp(1, 40), 1);
	for (let t = 0.0033; t < 0.05; t += 0.0033) { feed.advance(t); }
	feed.advance(0.05);
	assert.deepEqual(sink.stream.slice(0, 40), Array.from(ramp(1, 40)));
	assert.equal(sink.stream.length, 50);
});

test("feed: stereo chunks are passed on with their channel count", () => {
	const sink = new Sink();
	const feed = new PlayoutFeed(sink, 1000);
	feed.advance(0);
	feed.add(0, Int16Array.of(1, 100, 2, 200, 3, 300), 2); // three stereo frames: the sink above reads the left channel
	feed.advance(0.003);
	assert.deepEqual(sink.stream, [1, 2, 3]);
});

test("feed: after a stall longer than the analyser window only a window of silence is written, stale chunks are dropped", () => {
	const sink = new Sink(); // window: 100 samples = 100 ms
	const feed = new PlayoutFeed(sink, 1000);
	feed.advance(10);
	feed.add(10.06, ramp(1, 40), 1);
	feed.advance(50); // the page was frozen for 40 s
	assert.ok(sink.stream.length <= 105, `${sink.stream.length} samples written`);
	assert.equal(feed.queued, 0);
	assert.ok(allZero(sink.stream));
	feed.add(50.06, ramp(7, 40), 1); // and it carries on normally
	feed.advance(50.07); // (steps of less than the window, which is 100 ms here)
	feed.advance(50.14);
	assert.ok(sink.stream.includes(7) && sink.stream.includes(46));
});

test("feed: dropQueued forgets chunks that were not yet audible (a resync); reset restarts the clock", () => {
	const sink = new Sink(1000);
	const feed = new PlayoutFeed(sink, 1000);
	feed.advance(0);
	feed.add(0.05, ramp(1, 40), 1);
	feed.add(0.09, ramp(41, 40), 1);
	feed.dropQueued();
	feed.advance(0.2);
	assert.ok(allZero(sink.stream) && sink.stream.length == 200);
	feed.add(1, ramp(1, 10), 1);
	feed.reset();
	assert.equal(feed.queued, 0);
	const before = sink.stream.length;
	feed.advance(5); // the first call after a reset only starts the clock
	assert.equal(sink.stream.length, before);
});

test("feed at 44.1 kHz keeps sample accuracy over 20 s on a clock two weeks old (nothing lost, repeated or reordered)", () => {
	const sink = new Sink(4096);
	const feed = new PlayoutFeed(sink, 44100);
	const playout = new Playout();
	const start = 1234567.25;
	let t = start;
	feed.advance(t);
	let sent = 0;
	for (let i = 0; i < 500; i++) { // 500 chunks of 40 ms, a frame every 20 ms (like a 50 Hz display)
		const at = playout.place(t, 1764 / 44100, i + 1).at;
		feed.add(at, Int16Array.from({ length: 1764 }, (_, j) => 1 + (sent + j) % 30000), 1); // never 0
		sent += 1764;
		t += 0.02; feed.advance(t);
		t += 0.02; feed.advance(t);
	}
	assert.equal(playout.restarts, 1);
	assert.equal(playout.resyncs, 0);
	const audible = sink.stream.filter(v => v != 0);
	assert.equal(audible[0], 1);
	audible.forEach((v, i) => { if (i > 0 && v != audible[i - 1]! % 30000 + 1) { assert.fail(`sample ${i}: ${v} after ${audible[i - 1]}`); } });
	near(audible.length, Math.floor((20 - 0.06) * 44100), 2, "samples heard in 20 s minus the 60 ms buffer");
	assert.equal(sink.stream.indexOf(1), sink.stream.findIndex(v => v != 0)); // silence only before the first chunk
	near(sink.stream.indexOf(1), 0.06 * 44100, 2, "the buffer is 60 ms");
});
