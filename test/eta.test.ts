import { test } from "node:test";
import assert from "node:assert/strict";
import { addSample, etaSeconds, formatEta, formatSpeed, progressView, speedOf } from "../app/js/eta.js";
import type { ProgressInput, Sample } from "../app/js/eta.js";

const MB = 1024 * 1024;
const base: ProgressInput = { running: true, stopped: false, failed: false, finished: false, bytesDone: 0, bytesTotal: 100 * MB, bytesUnknown: false, filesDone: 0, filesTotal: 4 };

test("speed needs a span of data and is averaged over the window", () => {
	let s: Sample[] = [];
	s = addSample(s, { t: 0, bytes: 0 });
	assert.equal(speedOf(s), null);
	s = addSample(s, { t: 1000, bytes: 1 * MB });
	assert.equal(speedOf(s), null); // 1 s is too short
	s = addSample(s, { t: 4000, bytes: 8 * MB });
	assert.equal(speedOf(s), 2 * MB);
});

test("old samples leave the window, so the speed follows the recent rate", () => {
	let s: Sample[] = [];
	for (let t = 0; t <= 60000; t += 1000) { s = addSample(s, { t, bytes: t < 30000 ? t * 1000 : 30000 * 1000 + (t - 30000) * 100 }); }
	const speed = speedOf(s) as number;
	assert.ok(speed > 90000 && speed <= 100000, String(speed));
	assert.ok(s.length <= 16);
});

test("a byte count that drops (new sync) clears the window", () => {
	let s: Sample[] = [{ t: 0, bytes: 0 }, { t: 5000, bytes: 5 * MB }];
	s = addSample(s, { t: 6000, bytes: 0 });
	assert.equal(s.length, 1);
});

test("eta is unknown without a known total or a speed", () => {
	assert.equal(etaSeconds(10 * MB, 1 * MB, false), null);
	assert.equal(etaSeconds(10 * MB, null, true), null);
	assert.equal(etaSeconds(10 * MB, 0, true), null);
	assert.equal(etaSeconds(10 * MB, 1 * MB, true), 10);
	assert.equal(etaSeconds(0, 1 * MB, true), 0);
});

test("eta text", () => {
	assert.equal(formatEta(null), "");
	assert.equal(formatEta(3), "a few seconds left");
	assert.equal(formatEta(30), "less than a minute left");
	assert.equal(formatEta(60), "about 1 min left");
	assert.equal(formatEta(180), "about 3 min left");
	assert.equal(formatEta(3600), "about 1 h left");
	assert.equal(formatEta(3600 + 25 * 60), "about 1 h 25 min left");
	assert.equal(formatEta(3600 * 2 - 10), "about 2 h left");
});

test("speed text", () => {
	assert.equal(formatSpeed(null), "");
	assert.equal(formatSpeed(512 * 1024), "512 kB/s");
	assert.equal(formatSpeed(2.5 * MB), "2.5 MB/s");
});

test("running with a known total: percent, megabytes, files, speed, eta", () => {
	const v = progressView({ ...base, bytesDone: 25 * MB, filesDone: 1 }, 1 * MB);
	assert.equal(v.state, "running");
	assert.equal(v.fraction, 0.25);
	assert.equal(v.text, "25% · 25.0 of 100.0 MB · 1 of 4 files · 1.0 MB/s · about 1 min left");
});

test("the fraction never goes past 1 even if the sizes were wrong", () => {
	assert.equal(progressView({ ...base, bytesDone: 150 * MB }, null).fraction, 1);
});

test("unknown total: indeterminate bar, no percent and no eta", () => {
	for (const p of [{ ...base, bytesUnknown: true, bytesDone: 5 * MB }, { ...base, bytesTotal: 0 }]) {
		const v = progressView(p, 1 * MB);
		assert.equal(v.state, "indeterminate");
		assert.equal(v.fraction, null);
		assert.ok(!v.text.includes("%"));
		assert.ok(!v.text.includes("left"));
	}
});

test("finished, stopped and failed", () => {
	const ended = { ...base, running: false, bytesDone: 100 * MB, filesDone: 4 };
	assert.deepEqual(progressView({ ...ended, finished: true }, null), { state: "done", fraction: 1, text: "Done · 4 of 4 files · 100.0 MB" });
	assert.equal(progressView({ ...ended, bytesDone: 40 * MB, filesDone: 1, stopped: true }, null).state, "stopped");
	assert.equal(progressView({ ...ended, failed: true }, null).text, "Failed");
	assert.equal(progressView({ ...ended }, null).state, "idle");
});
