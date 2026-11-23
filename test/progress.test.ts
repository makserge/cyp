import { test } from "node:test";
import assert from "node:assert/strict";
import { Ticker, elapsedNow, isKnownDuration, parseDuration, progressFraction, safeElapsed, seekTarget, shouldTick, showTimeline } from "../app/js/progress.js";
import type { Timers } from "../app/js/progress.js";
import { subtitle } from "../app/js/format.js";

// Fake timers: the handles that are set and not cleared
function fakeTimers() {
	const live = new Map<number, () => void>();
	let next = 1;
	const timers: Timers = {
		set: cb => { live.set(next, cb); return next++; },
		clear: handle => { live.delete(handle as number); }
	};
	return { timers, live, tick: () => live.forEach(cb => cb()) };
}

const unknown: unknown[] = [undefined, null, "", "0", 0, NaN, "NaN", Infinity, "Infinity", -Infinity, -5, "abc"];

test("duration: only a finite number above zero is known", () => {
	for (const d of unknown) { assert.equal(isKnownDuration(Number(d)), false, String(d)); }
	assert.equal(isKnownDuration(215.5), true);
	for (const d of unknown) { assert.equal(parseDuration(d), 0, String(d)); }
	assert.equal(parseDuration("215.500"), 215.5);
});

test("progress fraction is always finite and between 0 and 1 (radio: elapsed over zero used to be Infinity)", () => {
	for (const d of unknown) {
		for (const e of [0, 12, NaN, Infinity, undefined]) {
			const f = progressFraction(e, typeof d == "string" ? Number(d) : d);
			assert.ok(Number.isFinite(f) && f == 0, `${String(e)}/${String(d)} -> ${f}`);
		}
	}
	assert.equal(progressFraction(50, 200), 0.25);
	assert.equal(progressFraction(300, 200), 1); // drifted past the end
	assert.equal(progressFraction(-3, 200), 0);
	assert.equal(progressFraction(NaN, 200), 0);
});

test("timeline is shown only for a song with a known duration", () => {
	assert.equal(showTimeline(200, true), true);
	assert.equal(showTimeline(200, false), false);
	for (const d of [0, NaN, Infinity, undefined]) { assert.equal(showTimeline(d, true), false, String(d)); }
});

test("seeking is refused with an unknown duration and clamped otherwise", () => {
	for (const d of [0, NaN, Infinity, undefined, null, -1]) { assert.equal(seekTarget(10, d), null, String(d)); }
	assert.equal(seekTarget(NaN, 100), null);
	assert.equal(seekTarget(Infinity, 100), null);
	assert.equal(seekTarget(30, 100), 30);
	assert.equal(seekTarget(130, 100), 100);
	assert.equal(seekTarget(-4, 100), 0);
});

test("elapsed time: grows only while playing, never NaN or negative", () => {
	assert.equal(elapsedNow(10, 1000, 4000, true, true), 13);
	assert.equal(elapsedNow(10, 1000, 4000, false, true), 10);
	assert.equal(elapsedNow(10, 1000, 4000, true, false), 0);
	assert.equal(elapsedNow(10, 5000, 4000, true, true), 10); // clock went back
	assert.equal(elapsedNow(NaN, 0, 1000, true, true), 1);
	assert.equal(safeElapsed("x"), 0);
});

test("the subtitle of a stream with a bad duration has no NaN", () => {
	const song = { file: "http://radio/stream", Name: "Radio" };
	assert.equal(subtitle({ ...song, duration: "Infinity" }), "Radio");
	assert.equal(subtitle({ ...song, duration: "0" }), "Radio");
	assert.equal(subtitle({ ...song, duration: "abc" }), "Radio");
	assert.equal(subtitle({ ...song, duration: "125" }), "Radio · 2:05");
});

test("the tick runs only while playing and not shutting down", () => {
	assert.equal(shouldTick("play", false), true);
	for (const s of ["pause", "stop", "", undefined]) { assert.equal(shouldTick(s, false), false, String(s)); }
	assert.equal(shouldTick("play", true), false);
});

test("ticker: start is idempotent, stop clears the timer and the callback is not called any more", () => {
	const { timers, live, tick } = fakeTimers();
	let n = 0;
	const t = new Ticker(() => n++, 500, timers);
	t.start(); t.start();
	assert.equal(live.size, 1);
	assert.equal(t.running, true);
	tick();
	assert.equal(n, 1);
	t.stop(); t.stop();
	assert.equal(live.size, 0);
	assert.equal(t.running, false);
	tick();
	assert.equal(n, 1);
	t.start(); // can be started again (after a reconnect)
	assert.equal(live.size, 1);
});

test("shutdown scenario: a started track timer is cleared and a late status does not restart it", () => {
	const { timers, live } = fakeTimers();
	const t = new Ticker(() => {}, 500, timers);
	let shuttingDown = false;
	const sync = (state: string) => { if (shouldTick(state, shuttingDown)) { t.start(); } else { t.stop(); } };

	sync("play");
	assert.equal(live.size, 1);
	shuttingDown = true; t.stop(); // the shutdown handler
	assert.equal(live.size, 0);
	sync("play"); // a status answer that was already on its way
	assert.equal(live.size, 0);
});
