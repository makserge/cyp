import { test } from "node:test";
import assert from "node:assert/strict";
import { Controller, RangeMap, SpeedEwma, etaOf, parseContentRange } from "../transfer.js";

const MB = 1024 * 1024;

// A small seeded random generator, so the noisy cases are repeatable
function rng(seed: number): () => number {
	let s = seed;
	return () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
}

// Runs the controller against a simulated link: goodput(k) in bytes per second. Returns the k and goodput per window.
function simulate(link: (k: number) => number, k0: number, kMax: number, windows: number, opts: { ceiling?: number | null; noise?: number; seed?: number } = {}) {
	const ctrl = new Controller(k0, kMax, opts.ceiling ?? null);
	const rand = rng(opts.seed ?? 1);
	const ks: number[] = [];
	const gs: number[] = [];
	for (let i = 0; i < windows; i++) {
		const g = link(ctrl.k) * (1 + (opts.noise ?? 0) * (rand() * 2 - 1));
		ks.push(ctrl.k);
		gs.push(g);
		ctrl.onWindow({ goodput: g, errors: 0, throttled: false });
	}
	return { ks, gs, ctrl };
}

const mean = (a: number[]): number => a.reduce((x, y) => x + y, 0) / a.length;

test("controller: a link that grows with every stream is filled up to 8 streams within 10 windows", () => {
	const { ks } = simulate(k => 5 * MB * k, 1, 8, 40);
	assert.equal(ks[9], 8, ks.join(","));
	assert.ok(ks.slice(10).every(k => k == 8));
});

test("controller: flat after 2 streams: stays near the plateau, goodput within 5 % of the maximum on average", () => {
	const link = (k: number): number => 20 * MB * Math.min(k, 2);
	const { ks, gs } = simulate(link, 4, 8, 120);
	assert.ok(Math.max(...ks) <= 5, ks.join(","));
	assert.ok(mean(gs.slice(10)) >= 0.95 * 40 * MB);
});

test("controller: ramp from one stream to the plateau of a link that saturates at 4 streams", () => {
	const link = (k: number): number => 10 * MB * Math.min(k, 4);
	const { ks, gs } = simulate(link, 1, 8, 60);
	assert.ok(ks.slice(8).every(k => k >= 4 && k <= 5), ks.join(","));
	assert.ok(mean(gs.slice(8)) >= 0.9 * 40 * MB);
});

test("controller: disk bound (more streams do not help): efficiency stays at least 80 % of the maximum", () => {
	const link = (k: number): number => Math.min(30 * MB, 15 * MB * k);
	const { gs } = simulate(link, 2, 8, 100, { ceiling: 30 * MB });
	assert.ok(mean(gs) >= 0.8 * 30 * MB);
});

test("controller: noisy link (+-10 %) reaches at least 80 % of the simulated maximum", () => {
	const link = (k: number): number => 8 * MB * Math.min(k, 6);
	for (const seed of [1, 2, 3]) {
		const { gs } = simulate(link, 2, 8, 80, { noise: 0.1, seed });
		assert.ok(mean(gs.slice(10)) >= 0.8 * 48 * MB, `seed ${seed}: ${mean(gs.slice(10)) / MB}`);
	}
});

test("controller: too many streams make the link slower: it steps down from the start value", () => {
	const link = (k: number): number => k <= 3 ? 10 * MB * k : Math.max(2 * MB, 30 * MB - 8 * MB * (k - 3));
	const { ks, gs } = simulate(link, 8, 8, 80, { ceiling: 30 * MB });
	assert.ok((ks[ks.length - 1] as number) <= 4, ks.join(","));
	assert.ok(mean(gs.slice(-10)) >= 0.7 * 30 * MB);
});

test("controller: errors and 503 halve the streams and hold the next two windows", () => {
	for (const bad of [{ errors: 1, throttled: false }, { errors: 0, throttled: true }]) {
		const ctrl = new Controller(8, 8);
		assert.equal(ctrl.onWindow({ goodput: 50 * MB, ...bad }), 4);
		assert.equal(ctrl.onWindow({ goodput: 50 * MB, errors: 0, throttled: false }), 4); // hold
		assert.equal(ctrl.onWindow({ goodput: 50 * MB, errors: 0, throttled: false }), 4); // hold
		assert.equal(ctrl.onWindow({ goodput: 50 * MB, ...bad }), 2);
	}
	const one = new Controller(1, 8);
	assert.equal(one.onWindow({ goodput: 1, errors: 3, throttled: false }), 1);
});

test("controller: a lower server limit (X-Max-Streams) caps k at once; k never exceeds kMax", () => {
	const ctrl = new Controller(6, 8);
	ctrl.setMax(2);
	assert.equal(ctrl.k, 2);
	for (let i = 0; i < 30; i++) { ctrl.onWindow({ goodput: 10 * MB * ctrl.k, errors: 0, throttled: false }); }
	assert.ok(ctrl.k <= 2);
	assert.equal(new Controller(20, 50).k, 8);
});

test("controller: one more stream is tried every 60 s (20 windows) after a failed try", () => {
	const link = (k: number): number => 20 * MB * Math.min(k, 2);
	const ctrl = new Controller(4, 8);
	const ups: number[] = [];
	let prev = ctrl.k;
	for (let i = 0; i < 70; i++) {
		ctrl.onWindow({ goodput: link(ctrl.k), errors: 0, throttled: false });
		if (ctrl.k > prev) { ups.push(i); }
		prev = ctrl.k;
	}
	assert.ok(ups.length >= 3 && ups.length <= 5, ups.join(","));
	assert.ok(ups.slice(1).every((w, i) => w - (ups[i] as number) >= 20 - 1));
});

test("range map: adding merges touching and overlapping ranges, missing() gives the gaps", () => {
	const m = new RangeMap();
	m.add(10, 20);
	m.add(30, 40);
	m.add(20, 30);
	assert.deepEqual(m.toJSON(), [[10, 40]]);
	m.add(0, 5);
	m.add(35, 100);
	assert.deepEqual(m.toJSON(), [[0, 5], [10, 100]]);
	assert.equal(m.covered(), 95);
	assert.deepEqual(m.missing(120), [[5, 10], [100, 120]]);
	m.add(5, 10);
	m.add(100, 120);
	assert.ok(m.isComplete(120));
	assert.ok(!m.isComplete(121));
	assert.deepEqual(new RangeMap().missing(50), [[0, 50]]);
});

test("range map: persistence round trip and validation of a stored map", () => {
	const m = new RangeMap();
	m.add(0, 100);
	m.add(200, 300);
	const back = RangeMap.fromJSON(JSON.parse(JSON.stringify(m.toJSON())), 1000);
	assert.deepEqual(back?.toJSON(), [[0, 100], [200, 300]]);
	assert.equal(RangeMap.fromJSON([[0, 2000]], 1000), null); // beyond the size
	assert.equal(RangeMap.fromJSON([[5, 5]], 1000), null);
	assert.equal(RangeMap.fromJSON([[0, 1.5]], 1000), null);
	assert.equal(RangeMap.fromJSON("x", 1000), null);
	assert.equal(RangeMap.fromJSON([[0]], 1000), null);
});

test("speed: EWMA over 15 s follows a change of rate, needs 1.5 s of data, ignores a rollback", () => {
	const s = new SpeedEwma(15000);
	assert.equal(s.update(0, 0), null);
	assert.equal(s.update(1000, 1 * MB), null); // too short
	assert.equal(s.update(2000, 4 * MB), 2 * MB); // 4 MB in 2 s
	let t = 2000;
	let bytes = 4 * MB;
	for (let i = 0; i < 60; i++) { t += 1000; bytes += 8 * MB; s.update(t, bytes); }
	assert.ok((s.speed as number) > 7.5 * MB && (s.speed as number) <= 8 * MB, String(s.speed));
	const before = s.speed;
	s.update(t + 1000, bytes - 5 * MB); // a failed file rolls the counter back: no negative speed
	assert.equal(s.speed, before);
	for (let i = 0; i < 60; i++) { t += 1000; s.update(t + 2000, bytes - 5 * MB); }
	assert.ok((s.speed as number) < 0.25 * MB);
});

test("eta: bytes left over speed; unknown without speed or total", () => {
	assert.equal(etaOf(100 * MB, 10 * MB, true), 10);
	assert.equal(etaOf(100 * MB, null, true), null);
	assert.equal(etaOf(100 * MB, 0.5, true), null);
	assert.equal(etaOf(100 * MB, 10 * MB, false), null);
	assert.equal(etaOf(0, 10 * MB, true), 0);
});

test("Content-Range parsing", () => {
	assert.deepEqual(parseContentRange("bytes 0-99/1000"), { start: 0, end: 99, total: 1000 });
	assert.equal(parseContentRange("bytes */1000"), null);
	assert.equal(parseContentRange("bytes 0-99/*"), null);
	assert.equal(parseContentRange(""), null);
});
