import { test } from "node:test";
import assert from "node:assert/strict";
import { BALANCE_MAX_DB, BANDS, DEFAULT_SCALE, NEUTRAL_PERCENT, PRESETS, bandValues, clippingRisk, dbToPercent, flatSettings, percentToDb, pluginRangeDb, presetName, validateEq } from "../eq-math.js";

test("dB to percent: the plugin range is -48..+24 dB over 0..100 %, 0 dB is 66.67 % (67)", () => {
	const [lo, hi] = pluginRangeDb();
	assert.ok(Math.abs(lo + 48) < 1e-9 && Math.abs(hi - 24) < 1e-9);
	assert.ok(Math.abs(DEFAULT_SCALE.zeroPercent - 66.6667) < 1e-3 && Math.abs(DEFAULT_SCALE.percentPerDb - 100 / 72) < 1e-12);
	assert.equal(NEUTRAL_PERCENT, 67);
	const cases: [number, number][] = [[-48, 0], [-12, 50], [-6, 58], [0, 67], [6, 75], [12, 83], [24, 100], [99, 100], [-99, 0]];
	for (const [db, percent] of cases) { assert.equal(dbToPercent(db), percent, `${db} dB`); }
});

test("percent to dB is the inverse: 1 % = 0.72 dB, round trip within half a percent", () => {
	assert.ok(Math.abs(percentToDb(0) + 48) < 1e-9 && Math.abs(percentToDb(100) - 24) < 1e-9);
	assert.ok(Math.abs(percentToDb(1) - percentToDb(0) - 0.72) < 1e-9);
	for (let p = 0; p <= 100; p++) { assert.equal(dbToPercent(percentToDb(p)), p); }
	for (let db = -48; db <= 24; db += 0.25) { assert.ok(Math.abs(percentToDb(dbToPercent(db)) - db) <= 0.36 + 1e-9, String(db)); }
});

test("ten bands from 31 Hz to 16 kHz, control names are fixed", () => {
	assert.equal(BANDS.length, 10);
	assert.equal(BANDS[0]?.control, "00. 31 Hz");
	assert.equal(BANDS[9]?.control, "09. 16 kHz");
	for (const preset of Object.values(PRESETS)) { assert.equal(preset.length, 10); }
});

test("validation accepts good input and keeps the base for missing fields", () => {
	const base = { ...flatSettings(), preamp: 3 };
	const s = validateEq({ enabled: true, balance: -40.4 }, base);
	assert.equal(s.enabled, true);
	assert.equal(s.balance, -40);
	assert.equal(s.preamp, 3);
});

test("validation rejects everything strange", () => {
	const bad: unknown[] = [
		null, [], "x", 5,
		{ enabled: "yes" }, { enabled: 1 },
		{ preamp: 13 }, { preamp: -12.5 }, { preamp: "3" }, { preamp: NaN }, { preamp: Infinity },
		{ balance: 101 }, { balance: "left" },
		{ bands: [] }, { bands: [0, 0, 0] }, { bands: new Array(10).fill(13) }, { bands: new Array(10).fill("0") },
		{ bands: new Array(11).fill(0) }, { bands: "00. 31 Hz" },
		{ control: "00. 31 Hz; rm -rf /" }, { "$(reboot)": 1 },
	];
	for (const input of bad) { assert.throws(() => validateEq(input), Error, JSON.stringify(input)); }
});

test("a disabled equaliser is flat, balance and preamp are ignored", () => {
	const s = { ...flatSettings(), enabled: false, preamp: 6, balance: 50, bands: new Array(10).fill(12) };
	for (const v of bandValues(s)) { assert.deepEqual([v.left, v.right], [67, 67]); }
});

test("bands, preamp and balance become percentages", () => {
	const s = { ...flatSettings(), enabled: true, bands: [12, -12, 0, 0, 0, 0, 0, 0, 0, 0] };
	const v = bandValues(s);
	assert.deepEqual([v[0]?.left, v[0]?.right, v[1]?.left, v[2]?.left], [83, 83, 50, 67]);
	// preamp shifts all bands in dB: -12 / +12 with the bands at both ends of the user range
	const down = bandValues({ ...s, preamp: -12 });
	assert.deepEqual([down[0]?.left, down[1]?.left, down[2]?.left], [67, 33, 50]); // 0, -24, -12 dB
	const up = bandValues({ ...s, preamp: 12 });
	assert.deepEqual([up[0]?.left, up[1]?.left, up[2]?.left], [100, 67, 83]); // +24, 0, +12 dB
	assert.equal(bandValues({ ...s, preamp: -6 })[2]?.left, 58);
	// beyond the plugin's range the value stops at the end (the user range cannot get there, a hand-edited eq.json can)
	const wild = bandValues({ ...flatSettings(), enabled: true, preamp: 40, bands: [40, -90, 0, 0, 0, 0, 0, 0, 0, 0] });
	assert.deepEqual([wild[0]?.left, wild[1]?.left], [100, 0]);
});

test("balance is a level difference in dB per channel: the far channel loses 48 dB * |balance| / 100", () => {
	assert.equal(BALANCE_MAX_DB, 48);
	const flat = { ...flatSettings(), enabled: true };
	const pair = (balance: number, bands = 0, preamp = 0) => {
		const x = bandValues({ ...flat, balance, preamp, bands: BANDS.map(() => bands) })[0];
		return [x?.left, x?.right];
	};
	assert.deepEqual(pair(0), [67, 67]);
	assert.deepEqual(pair(100), [0, 67]); // right only: left at -48 dB
	assert.deepEqual(pair(-100), [67, 0]);
	assert.deepEqual(pair(50), [33, 67]); // left -24 dB
	assert.deepEqual(pair(-50), [67, 33]);
	assert.deepEqual(pair(25), [50, 67]); // left -12 dB
	// the dB maths comes first: a +12 dB band at balance 100 is -36 dB on the far side, +12 dB (83 %) on the near side
	assert.deepEqual(pair(100, 12), [17, 83]);
	// the owner's saved curve: preamp -5.5, balance 100, band +12 dB -> +6.5 dB near, -41.5 dB far
	assert.deepEqual(pair(100, 12, -5.5), [9, 76]);
	// the far channel stops at the bottom of the plugin range
	assert.deepEqual(pair(100, -12, -12), [0, 33]);
	for (const x of bandValues({ ...flat, balance: 77, bands: [12, -12, 5, 0, 0, 0, 0, 0, 0, 0] })) {
		assert.ok(Number.isInteger(x.left) && x.left >= 0 && x.left <= 100 && Number.isInteger(x.right) && x.right >= 0 && x.right <= 100);
		assert.ok(BANDS.some(b => b.control == x.control));
	}
});

test("clipping risk: a band plus the preamp above +12 dB", () => {
	assert.equal(clippingRisk({ preamp: 0, bands: [12, 0] }), false);
	assert.equal(clippingRisk({ preamp: 0.5, bands: [12, 0] }), true);
	assert.equal(clippingRisk({ preamp: -5.5, bands: [12, 12] }), false);
	assert.equal(clippingRisk({ preamp: 6, bands: [-12, 7] }), true);
});

test("preset names", () => {
	assert.equal(presetName(PRESETS["Vocal"] ?? []), "Vocal");
	assert.equal(presetName([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), "");
});
