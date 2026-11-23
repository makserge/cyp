// Written from SPEC-CYP.md and public standards (W3C Web Audio API, equal-tempered third-octave grid); no third-party code.
// The picture of the spectrum strip (app/js/spectrum-bars.ts): band table, band levels from FFT bins, dB normalisation,
// peak hold and fall, LED layout, drawing and the label row. Expected numbers come from the acceptance table of the spec.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Bars, bandsPerOctave, barPixels, buildBands, drawLeds, drawScale, labelBand, layoutLeds, peakParams } from "../app/js/spectrum-bars.js";
import type { Band } from "../app/js/spectrum-bars.js";

const near = (actual: number, expected: number, tolerance: number, what = "") => assert.ok(Math.abs(actual - expected) <= tolerance, `${what} ${actual} vs ${expected} (tolerance ${tolerance})`);
const MIN_DB = -85;
const MAX_DB = -25;

function silence(bins = 2048): Float32Array { return new Float32Array(bins).fill(-Infinity); }

// a band by hand, for the level rules
function bandOf(binLo: number, ratioLo: number, binHi: number, ratioHi: number): Band {
	return { freq: 1, freqLo: 1, freqHi: 2, binLo, ratioLo, binHi, ratioHi };
}

function levelOf(band: Band, db: Float32Array): number {
	const bars = new Bars([band]);
	bars.update(db, MIN_DB, MAX_DB, peakParams(30, 500, 3.8, 100));
	return bars.value[0]!;
}
const toValue = (dbBand: number) => Math.min(1, Math.max(0, (dbBand - MIN_DB) / (MAX_DB - MIN_DB)));

// --- band table ---

const TABLE_441: Array<[number, number, number, number, number, number, number]> = [
	[20.6, 20, 23.12, 1, 0.893437, 2, 0.175359],
	[25.96, 23.12, 29.14, 2, 0.175359, 2, 0.746096],
	[32.7, 29.14, 36.71, 2, 0.746096, 3, 0.444894],
	[41.2, 36.71, 46.25, 3, 0.444894, 4, 0.319607],
	[51.91, 46.25, 58.27, 4, 0.319607, 5, 0.4344],
	[65.41, 58.27, 73.42, 5, 0.4344, 6, 0.830279],
	[82.41, 73.42, 92.5, 6, 0.830279, 8, 0.605505],
	[103.8, 92.5, 116.5, 8, 0.605505, 10, 0.827375],
	[130.8, 116.5, 146.8, 10, 0.827375, 13, 0.643289],
	[164.8, 146.8, 185, 13, 0.643289, 17, 0.187087],
	[207.7, 185, 233.1, 17, 0.187087, 21, 0.65555],
	[261.6, 233.1, 293.7, 21, 0.65555, 27, 0.282478],
	[329.6, 293.7, 370, 27, 0.282478, 34, 0.368903],
	[415.3, 370, 466.2, 34, 0.368903, 43, 0.302995],
	[523.3, 466.2, 587.3, 43, 0.302995, 54, 0.550588],
	[659.3, 587.3, 740, 54, 0.550588, 68, 0.732498],
	[830.6, 740, 932.3, 68, 0.732498, 86, 0.59325],
	[1047, 932.3, 1175, 86, 0.59325, 109, 0.134317],
	[1319, 1175, 1480, 109, 0.134317, 137, 0.463036],
	[1661, 1480, 1865, 137, 0.463036, 173, 0.221358],
	[2093, 1865, 2349, 173, 0.221358, 218, 0.175024],
	[2637, 2349, 2960, 218, 0.175024, 274, 0.92439],
	[3322, 2960, 3729, 274, 0.92439, 346, 0.349171],
	[4186, 3729, 4699, 346, 0.349171, 436, 0.44255],
	[5274, 4699, 5920, 436, 0.44255, 549, 0.848643],
	[6645, 5920, 7459, 549, 0.848643, 692, 0.790686],
	[8372, 7459, 9397, 692, 0.790686, 872, 0.79175],
	[10548, 9397, 11840, 872, 0.79175, 1099, 0.697148],
	[13290, 11840, 14917, 1099, 0.697148, 1385, 0.488344],
];

test("bandsPerOctave: mode 6 is third octaves, anything else throws", () => {
	assert.equal(bandsPerOctave(6), 3);
	assert.throws(() => bandsPerOctave(5), Error);
	assert.throws(() => bandsPerOctave(0), Error);
});

test("band table at 44.1 kHz: 29 bands, centres, edges, bins and log ratios of the spec", () => {
	const bands = buildBands(44100, 4096, 20, 16000, 3);
	assert.equal(bands.length, 29);
	TABLE_441.forEach(([freq, lo, hi, binLo, ratioLo, binHi, ratioHi], i) => {
		const b = bands[i]!;
		assert.equal(b.freq, freq, `centre ${i}`);
		assert.equal(b.freqLo, lo, `lower edge ${i}`);
		assert.equal(b.freqHi, hi, `upper edge ${i}`);
		assert.equal(b.binLo, binLo, `bin lo ${i}`);
		assert.equal(b.binHi, binHi, `bin hi ${i}`);
		near(b.ratioLo, ratioLo, 2e-6, `ratio lo ${i}`);
		near(b.ratioHi, ratioHi, 2e-6, `ratio hi ${i}`);
	});
});

test("band table at 48 kHz: same centres and edges, other bins and ratios", () => {
	const a = buildBands(44100, 4096, 20, 16000, 3);
	const b = buildBands(48000, 4096, 20, 16000, 3);
	assert.equal(b.length, 29);
	b.forEach((band, i) => { assert.equal(band.freq, a[i]!.freq); assert.equal(band.freqLo, a[i]!.freqLo); assert.equal(band.freqHi, a[i]!.freqHi); });
	const check = (i: number, binLo: number, rLo: number, binHi: number, rHi: number) => {
		assert.equal(b[i]!.binLo, binLo); assert.equal(b[i]!.binHi, binHi);
		near(b[i]!.ratioLo, rLo, 2e-6); near(b[i]!.ratioHi, rHi, 2e-6);
	};
	check(0, 1, 0.771181, 1, 0.980323);
	check(1, 1, 0.980323, 2, 0.537098);
	check(17, 79, 0.557818, 100, 0.267641);
	check(28, 1010, 0.346779, 1272, 0.917363);
});

test("band table: the bands tile the axis, the lowest edge is clamped to 20 Hz, the first bands are narrower than 3 bins", () => {
	const bands = buildBands(44100, 4096, 20, 16000, 3);
	for (let i = 1; i < bands.length; i++) { assert.equal(bands[i]!.freqLo, bands[i - 1]!.freqHi); }
	assert.equal(bands[0]!.freqLo, 20);
	assert.equal(bands[0]!.freqHi, 23.12);
	assert.ok(bands[28]!.freqHi < 16000);
	assert.ok(bands[4]!.freqHi - bands[4]!.freqLo < 3 * 44100 / 4096);
	// a band whose edges lie in one bin (band 1: both in bin 2)
	assert.equal(bands[1]!.binLo, bands[1]!.binHi);
});

// --- band value from the bins, normalisation ---

test("normalisation: -85 -> 0, -70 -> 0.25, -55 -> 0.5, -25 and above -> 1, -Infinity and NaN -> 0", () => {
	const band = bandOf(1, 0, 3, 0);
	const one = (dbValue: number) => levelOf(band, new Float32Array(8).fill(dbValue));
	near(one(-85), 0, 1e-9);
	near(one(-70), 0.25, 1e-6);
	near(one(-55), 0.5, 1e-6);
	near(one(-25), 1, 1e-9);
	assert.equal(one(0), 1);
	assert.equal(one(-100), 0);
	assert.equal(one(-Infinity), 0);
	assert.equal(one(NaN), 0);
});

test("band 1 of the real table, narrow (both edges in bin 2): the larger of two interpolations", () => {
	const bands = buildBands(44100, 4096, 20, 16000, 3);
	const db = silence(); db[2] = -50; db[3] = -60;
	const v = levelOf(bands[1]!, db);
	near(v, 0.554107, 1e-5);
	near(v, toValue(-50 - 10 * 0.175359), 1e-5);
});

test("band 0: edges between bins 1 and 3, no bin strictly between", () => {
	const bands = buildBands(44100, 4096, 20, 16000, 3);
	const db = silence(); db[1] = -70; db[2] = -60; db[3] = -65;
	near(levelOf(bands[0]!, db), 0.402053, 1e-5);
});

test("generic band: edges and the bins strictly between them", () => {
	const band = bandOf(10, 0.5, 14, 0.25);
	const make = () => { const db = new Float32Array(2048).fill(-100); [-60, -50, -20, -70, -40, -30].forEach((x, i) => { db[10 + i] = x; }); return db; };
	near(levelOf(band, make()), toValue(-20), 1e-6); // bin 12 wins
	const quiet = make(); quiet[12] = -80;
	near(levelOf(band, quiet), toValue(-37.5), 1e-6); // the upper edge (-40 + 10 * 0.25) wins
	const loud = make(); loud[12] = -80; loud[10] = -10; loud[11] = -30;
	near(levelOf(band, loud), toValue(-20), 1e-6); // lower edge -10 + (-20) * 0.5 = -20
	assert.equal(levelOf(band, silence()), 0);
});

test("bins outside the two edge bins are ignored", () => {
	const band = bandOf(10, 0, 14, 0);
	const db = silence(); db[9] = -30; db[15] = -30;
	assert.equal(levelOf(band, db), 0);
});

test("a tone of A = 0.01 on bin 100 lights band 17 only (unsmoothed and after the first smoothed analysis)", () => {
	const bands = buildBands(44100, 4096, 20, 16000, 3);
	const db = silence();
	db[100] = -53.556; db[99] = db[101] = -58.062; db[98] = db[102] = -73.979;
	const bars = new Bars(bands);
	bars.update(db, MIN_DB, MAX_DB, peakParams(30, 500, 3.8, 100));
	near(bars.value[17]!, 0.524073, 1e-5);
	bars.value.forEach((v, i) => { if (i != 17) { assert.equal(v, 0, `band ${i}`); } });
	const smoothed = silence(); smoothed[100] = 20 * Math.log10(0.3 * 0.0021);
	bars.update(smoothed, MIN_DB, MAX_DB, peakParams(30, 500, 3.8, 100));
	near(bars.value[17]!, 0.34978, 1e-5);
});

test("a loud tone clamps to 1, the second smoothed analysis gives 0.9928", () => {
	const bands = buildBands(44100, 4096, 20, 16000, 3);
	const bars = new Bars(bands);
	const db = silence(); db[100] = -19.576;
	bars.update(db, MIN_DB, MAX_DB, peakParams(30, 500, 3.8, 100));
	assert.equal(bars.value[17], 1);
	db[100] = 20 * Math.log10(0.7 * 0.0315 + 0.3 * 0.105);
	bars.update(db, MIN_DB, MAX_DB, peakParams(30, 500, 3.8, 100));
	near(bars.value[17]!, 0.9928, 3e-4); // spec rounds -25.43 dB; exact -25.4247 dB
});

test("silence: -Infinity, NaN and -200 dB give 0 and never NaN", () => {
	const bands = buildBands(44100, 4096, 20, 16000, 3);
	const bars = new Bars(bands);
	for (const fill of [-Infinity, NaN, -200, -300]) {
		bars.update(new Float32Array(2048).fill(fill), MIN_DB, MAX_DB, peakParams(30, 500, 3.8, 100));
		assert.ok(bars.value.every(v => v === 0), `fill ${fill}`);
	}
	assert.equal(bars.idle, true);
});

test("an edge between a finite and a silent bin stays within 0..1 and is never NaN", () => {
	const bands = buildBands(44100, 4096, 20, 16000, 3);
	const db = silence(); db[2] = -50;
	const v = levelOf(bands[1]!, db);
	assert.ok(v >= 0 && v <= 1 && !Number.isNaN(v));
});

test("Bars: two instances do not interfere, reset clears everything", () => {
	const bands = buildBands(44100, 4096, 20, 16000, 3);
	const a = new Bars(bands);
	const b = new Bars(bands);
	const db = new Float32Array(2048).fill(-30);
	a.update(db, MIN_DB, MAX_DB, peakParams(30, 500, 3.8, 100));
	assert.equal(a.idle, false);
	assert.equal(b.idle, true);
	assert.equal(b.value[5], 0);
	a.reset();
	assert.equal(a.idle, true);
	assert.equal(a.value[5], 0);
});

// --- peaks ---

test("peakParams: 100 css px and the real box", () => {
	const p = peakParams(30, 500, 3.8, 100);
	assert.equal(p.holdFrames, 15);
	near(p.fall, 0.0422222, 1e-7);
	near(peakParams(30, 500, 3.8, 116 / 1.4875).fall, 0.054143, 1e-6);
});

test("peak: held for 16 frames, then falls with growing speed, gone at frame 23", () => {
	const params = peakParams(30, 500, 3.8, 100);
	const bars = new Bars([bandOf(0, 0, 1, 0)]);
	const loud = new Float32Array(8).fill(MAX_DB);
	const quiet = new Float32Array(8).fill(-Infinity);
	bars.update(loud, MIN_DB, MAX_DB, params);
	assert.equal(bars.peakAt(0), 1);
	const expected = [1, 0.957778, 0.873333, 0.746667, 0.577778, 0.366667, 0.113333];
	for (let frame = 2; frame <= 16; frame++) {
		bars.update(quiet, MIN_DB, MAX_DB, params);
		assert.equal(bars.value[0], 0);
		assert.equal(bars.peakAt(0), 1, `frame ${frame}`);
	}
	for (let n = 1; n <= 6; n++) {
		bars.update(quiet, MIN_DB, MAX_DB, params);
		near(bars.peakAt(0), expected[n]!, 1e-6, `frame ${16 + n}`);
		near(bars.peakAt(0), 1 - params.fall * n * (n + 1) / 2, 1e-12);
		assert.equal(bars.idle, false);
	}
	bars.update(quiet, MIN_DB, MAX_DB, params); // frame 23 would be -0.18: the marker is gone
	assert.equal(bars.peakAt(0), 0);
	assert.equal(bars.idle, true);
});

test("peak: a new value 0.5 sets the marker, a lower one keeps it and restarts nothing", () => {
	const params = peakParams(30, 500, 3.8, 100);
	const bars = new Bars([bandOf(0, 0, 1, 0)]);
	const at = (v: number) => new Float32Array(8).fill(MIN_DB + v * (MAX_DB - MIN_DB));
	bars.update(at(0.5), MIN_DB, MAX_DB, params);
	near(bars.peakAt(0), 0.5, 1e-6);
	bars.update(at(0.25), MIN_DB, MAX_DB, params);
	near(bars.peakAt(0), 0.5, 1e-6);
	near(bars.value[0]!, 0.25, 1e-6);
});

// --- layout ---

test("layout A: 2700 x 200, 27 bars", () => {
	const l = layoutLeds(2700, 200, 27, 6, 1, false, 0.25);
	assert.equal(l.width, 2700);
	assert.equal(l.height, 200);
	assert.equal(l.gapV, 2);
	assert.equal(l.ledCount, 50);
	near(l.ledHeight, 2.04, 1e-12);
	assert.equal(l.slot, 100);
	assert.equal(l.barWidth, 75);
	assert.equal(l.posX[0], 12.5);
	assert.equal(l.posX[1], 112.5);
	assert.equal(l.posX[26], 2612.5);
	assert.deepEqual(l.dash, [l.ledHeight, 2]);
	assert.equal(barPixels(l, 0), 0);
	assert.equal(barPixels(l, 0.019), 0);
	near(barPixels(l, 0.02), 2.04, 1e-9);
	near(barPixels(l, 0.5), 99, 1e-9);
	near(barPixels(l, 0.999), 195.96, 1e-9);
	near(barPixels(l, 1), 200, 1e-9);
});

test("layout B: the real box, 1354 x 116 bar area (137 canvas minus the 21 px label row), 29 bars", () => {
	const l = layoutLeds(1354, 116, 29, 6, 1.4875, false, 0.25);
	assert.equal(l.gapV, 2);
	assert.equal(l.ledCount, 29);
	near(l.ledHeight, 118 / 29 - 2, 1e-12);
	near(l.slot, 46.6897, 1e-4);
	near(l.barWidth, 35.0172, 1e-4);
	near(l.posX[0]!, 5.8362, 1e-4);
	near(barPixels(l, 0.05), 2.068966, 1e-6);
	near(barPixels(l, 0.5), 54.9655, 1e-4);
	near(barPixels(l, 0.6), 67.1724, 1e-4);
	near(barPixels(l, 1), 116, 1e-9);
});

test("layout: low resolution hidpi halves the pixel ratio, a 137 px area gives 34 LEDs, mode is validated", () => {
	const l = layoutLeds(1000, 1000, 27, 6, 3, true, 0.25);
	assert.equal(l.gapV, 9);
	assert.equal(l.ledCount, 56);
	const full = layoutLeds(1354, 137, 29, 6, 1.4875, false, 0.25);
	assert.equal(full.ledCount, 34);
	near(full.ledHeight, 2.088235, 1e-6);
	assert.throws(() => layoutLeds(100, 100, 10, 5, 1, false, 0.25), Error);
});

// --- drawing, on a recording context ---

type Call = [string, ...unknown[]];
// textUnit: measureText gives textUnit / 2 px per character
function recorder(textUnit = 10): { ctx: CanvasRenderingContext2D; calls: Call[] } {
	const calls: Call[] = [];
	const state: Record<string, unknown> = {};
	const ctx = new Proxy({}, {
		get(_t, name: string) {
			if (name == "measureText") { return (text: string) => ({ width: textUnit * text.length / 2 }); }
			if (name in state) { return state[name]; }
			return (...args: unknown[]) => { calls.push([name, ...args]); };
		},
		set(_t, name: string, value) { state[name] = value; calls.push(["set " + name, value]); return true; },
	}) as unknown as CanvasRenderingContext2D;
	return { ctx, calls };
}

test("drawLeds: clears the bar area only, one dashed stroke per lit bar, one LED per peak marker", () => {
	const l = layoutLeds(2700, 200, 27, 6, 1, false, 0.25);
	const bands = buildBands(44100, 4096, 20, 16000, 3).slice(0, 27);
	const bars = new Bars(bands);
	const db = new Float32Array(2048).fill(-55); // every band 0.5
	bars.update(db, MIN_DB, MAX_DB, peakParams(30, 500, 3.8, 100));
	const { ctx, calls } = recorder();
	drawLeds(ctx, l, bars, "#123456");
	assert.deepEqual(calls[0], ["clearRect", 0, 0, 2700, 200]);
	assert.deepEqual(calls.find(c => c[0] == "setLineDash"), ["setLineDash", [l.ledHeight, 2]]);
	assert.deepEqual(calls[calls.length - 1], ["setLineDash", []]);
	assert.ok(calls.some(c => c[0] == "set lineWidth" && c[1] == 75));
	assert.equal(calls.filter(c => c[0] == "stroke").length, 27);
	assert.deepEqual(calls.find(c => c[0] == "moveTo"), ["moveTo", 50, 200]);
	const firstLine = calls.find(c => c[0] == "lineTo")!;
	assert.equal(firstLine[1], 50);
	near(firstLine[2] as number, 200 - 99, 1e-9);
	const rect = calls.find(c => c[0] == "fillRect")!;
	assert.equal(rect[1], 12.5); assert.equal(rect[3], 75);
	near(rect[2] as number, 101, 1e-9);
	near(rect[4] as number, 2.04, 1e-12);
	assert.equal(calls.filter(c => c[0] == "fillRect").length, 27);
});

test("drawLeds with everything 0 only clears", () => {
	const l = layoutLeds(2700, 200, 27, 6, 1, false, 0.25);
	const bars = new Bars(buildBands(44100, 4096, 20, 16000, 3).slice(0, 27));
	const { ctx, calls } = recorder();
	drawLeds(ctx, l, bars, "red");
	assert.equal(calls.filter(c => c[0] == "stroke" || c[0] == "fillRect").length, 0);
	assert.deepEqual(calls[0], ["clearRect", 0, 0, 2700, 200]);
});

// --- label row ---

test("labelBand: the lower edge belongs to the band, the last band keeps its upper edge, outside gets none", () => {
	const bands = buildBands(44100, 4096, 20, 16000, 3);
	const expected: Array<[number, number]> = [[20, 0], [50, 4], [100, 7], [200, 10], [500, 14], [1000, 17], [2000, 20], [5000, 24], [10000, 27]];
	for (const [f, i] of expected) { assert.equal(labelBand(f, bands), i, `${f} Hz`); }
	assert.equal(labelBand(19, bands), -1);
	assert.equal(labelBand(185, bands), 10);
	assert.equal(labelBand(14917, bands), 28);
	assert.equal(labelBand(16000, bands), -1);
	const b48 = buildBands(48000, 4096, 20, 16000, 3);
	for (const [f, i] of expected) { assert.equal(labelBand(f, b48), i, `${f} Hz at 48 kHz`); }
});

test("drawScale at 1354 px: nine labels centred under their bands, baseline 133, alpha 0.65", () => {
	const bands = buildBands(44100, 4096, 20, 16000, 3);
	const l = layoutLeds(1354, 116, 29, 6, 1.4875, false, 0.25);
	const { ctx, calls } = recorder(); // 5 px per character
	drawScale(ctx, l, bands, 21, 1.4875, "15.6px Arial", "#ddd");
	assert.deepEqual(calls[0], ["clearRect", 0, 116, 1354, 21]);
	assert.equal(calls[1]![0], "save");
	assert.equal(calls[calls.length - 1]![0], "restore");
	assert.ok(calls.some(c => c[0] == "set globalAlpha" && c[1] == 0.65));
	assert.ok(calls.some(c => c[0] == "set font" && c[1] == "15.6px Arial"));
	const texts = calls.filter(c => c[0] == "fillText");
	assert.deepEqual(texts.map(c => c[1]), ["20", "50", "100", "200", "500", "1k", "2k", "5k", "10k"]);
	const centres = [23.345, 210.103, 350.172, 490.241, 677.0, 817.069, 957.138, 1143.897, 1283.966];
	texts.forEach((c, i) => {
		const w = 5 * (c[1] as string).length;
		assert.equal(c[3], 133);
		near((c[2] as number) + w / 2, centres[i]!, 0.5 + 0.001, `label ${i}`);
		assert.equal(c[2], Math.round(c[2] as number));
	});
	assert.equal(texts[0]![2], 18); // 23.345 - 5 = 18.3
});

test("drawScale keeps labels inside the canvas and skips one that is too close to the previous", () => {
	const bands = buildBands(44100, 4096, 20, 16000, 3);
	const narrow = layoutLeds(290, 100, 29, 6, 1, false, 0.25); // slot 10 px: labels collide
	const { ctx, calls } = recorder(40); // 20 px per character
	drawScale(ctx, narrow, bands, 14, 1, "10px Arial", "#fff");
	const texts = calls.filter(c => c[0] == "fillText");
	assert.ok(texts.length > 0 && texts.length < 9);
	let right = -Infinity;
	for (const c of texts) {
		const left = c[2] as number;
		const w = 20 * (c[1] as string).length;
		assert.ok(left >= 0 && left + w <= 290 + 1e-9);
		assert.ok(left >= right + 4);
		right = left + w;
	}
});
