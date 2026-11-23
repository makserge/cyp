// The spectrum analyser: raw audio frames (framing), the server's packer, the page's playout timing and the fixed preset.
// Pure logic only; the canvas glue (spectrum-am.ts) needs a browser. The analysis is tested in spectrum-dsp.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PCM_HEADER, PCM_MAGIC, decodePcm, encodePcm, isSpectrumState, parseVisible } from "../spectrum-frame.js";
import { PcmPacker } from "../spectrum-pcm.js";
import { EXTRA_AHEAD_MS, JITTER_MS, Playout } from "../app/js/spectrum-playout.js";
import { GRADIENT_NAME, HIFI_GRADIENT, SPECTRUM_OPTIONS } from "../app/js/spectrum-preset.js";


test("a pcm frame survives encode and decode, mono and stereo", () => {
	for (const channels of [1, 2]) {
		const samples = Int16Array.from({ length: 20 * channels }, (_, i) => (i * 3001) % 65536 - 32768);
		const bytes = encodePcm({ channels, rate: 44100, seq: 4000000000, samples });
		assert.equal(bytes.length, PCM_HEADER + samples.length * 2);
		assert.equal(bytes[0], PCM_MAGIC);
		const back = decodePcm(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
		assert.ok(back);
		assert.equal(back.channels, channels);
		assert.equal(back.rate, 44100);
		assert.equal(back.seq, 4000000000);
		assert.deepEqual(Array.from(back.samples), Array.from(samples));
	}
});

test("samples are little endian 16 bit after the 12 byte header", () => {
	const bytes = encodePcm({ channels: 1, rate: 22050, seq: 1, samples: Int16Array.of(0x1234, -2) });
	assert.deepEqual(Array.from(bytes.slice(PCM_HEADER)), [0x34, 0x12, 0xfe, 0xff]);
	assert.deepEqual(Array.from(bytes.slice(4, 12)), [0, 0, 0x56, 0x22, 0, 0, 0, 1]); // rate 22050 and seq 1, big endian
});

test("decodePcm refuses everything that is not a frame of this version", () => {
	const good = encodePcm({ channels: 1, rate: 44100, seq: 1, samples: new Int16Array(4) });
	const buf = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
	assert.ok(decodePcm(buf(good)));
	assert.equal(decodePcm(new ArrayBuffer(3)), null);
	for (const [index, value] of [[0, 0x53], [1, 2], [2, 0], [2, 3]] as const) {
		const bad = good.slice(); bad[index] = value;
		assert.equal(decodePcm(buf(bad)), null, `byte ${index} = ${value}`);
	}
	assert.equal(decodePcm(buf(good.slice(0, good.length - 1))), null); // half a sample
	const stereoOdd = good.slice(0, PCM_HEADER + 6); stereoOdd[2] = 2; // 3 samples cannot be stereo frames
	assert.equal(decodePcm(buf(stereoOdd)), null);
	const rate = good.slice(); new DataView(rate.buffer).setUint32(4, 5);
	assert.equal(decodePcm(buf(rate)), null);
});

test("the page's message: only {visible: boolean} is understood, anything else is ignored", () => {
	assert.deepEqual(parseVisible('{"visible":true}'), { visible: true });
	assert.deepEqual(parseVisible('{"visible":false,"format":"bars"}'), { visible: false }); // extra keys of an older page are ignored
	for (const bad of ["", "nope", "[]", "null", '{"visible":"yes"}', '{"format":"pcm"}']) { assert.equal(parseVisible(bad), null, bad); }
});

test("the server's state message has no settings, only available, playing and a message", () => {
	assert.ok(isSpectrumState({ type: "state", available: true, playing: false, message: "" }));
	assert.ok(!isSpectrumState({ type: "state", available: true }));
	assert.ok(!isSpectrumState({ type: "bars", available: true, playing: true }));
});

// --- the server's packer ---

// stereo frames (left, right) as the bytes MPD's fifo delivers
function fifoBytes(frames: [number, number][]): Uint8Array {
	const out = new Uint8Array(frames.length * 4);
	const view = new DataView(out.buffer);
	frames.forEach(([l, r], i) => { view.setInt16(i * 4, l, true); view.setInt16(i * 4 + 2, r, true); });
	return out;
}
const ramp = (n: number): [number, number][] => Array.from({ length: n }, (_, i) => [i * 10 - 5000, 2000 - i * 3]);
const flat = (chunks: Int16Array[]) => chunks.flatMap(c => Array.from(c));

test("mono 44100: a 40 ms chunk is 1764 samples, left and right are averaged", () => {
	const packer = new PcmPacker();
	assert.equal(packer.rate, 44100);
	assert.equal(packer.chunkFrames, 1764);
	const frames = ramp(1764 * 2 + 100);
	const chunks = packer.push(fifoBytes(frames));
	assert.equal(chunks.length, 2);
	assert.ok(chunks.every(c => c.length == 1764));
	assert.deepEqual(flat(chunks).slice(0, 5), frames.slice(0, 5).map(([l, r]) => (l + r) >> 1));
	assert.equal(packer.push(fifoBytes(ramp(1664))).length, 1); // the 100 samples that were left over complete the third chunk
});

test("the bytes can arrive in any pieces: the result is the same", () => {
	const frames = ramp(1764 * 3);
	const bytes = fifoBytes(frames);
	const whole = flat(new PcmPacker().push(bytes));
	for (const piece of [1, 3, 5, 4097]) {
		const packer = new PcmPacker();
		const chunks: Int16Array[] = [];
		for (let i = 0; i < bytes.length; i += piece) { chunks.push(...packer.push(bytes.subarray(i, Math.min(bytes.length, i + piece)))); }
		assert.deepEqual(flat(chunks), whole, `pieces of ${piece} bytes`);
	}
	assert.equal(whole.length, 1764 * 3);
});

test("only the first `length` bytes of the buffer count (the server reuses one read buffer)", () => {
	const packer = new PcmPacker(10); // 441 frames
	const bytes = new Uint8Array(441 * 4 + 400);
	bytes.fill(0x7f, 441 * 4);
	assert.deepEqual(flat(packer.push(bytes, 441 * 4)), new Array(441).fill(0));
});

test("full scale samples do not overflow when averaged", () => {
	const out = flat(new PcmPacker(0.01).push(fifoBytes([[32767, 32767], [-32768, -32768], [32767, -32768]])));
	assert.deepEqual(out, [32767, -32768, -1]);
});

test("reset forgets the unfinished chunk and frame", () => {
	const packer = new PcmPacker(10);
	packer.push(fifoBytes(ramp(100)));
	packer.push(Uint8Array.of(1, 2, 3));
	packer.reset();
	assert.equal(packer.push(fifoBytes(ramp(440))).length, 0);
	assert.equal(packer.push(fifoBytes(ramp(1))).length, 1);
});

test("a 1 kHz tone keeps its frequency through the packer", () => {
	const frames: [number, number][] = Array.from({ length: 44100 }, (_, i) => { const v = Math.round(Math.sin(2 * Math.PI * 1000 * i / 44100) * 10000); return [v, v]; });
	const out = flat(new PcmPacker().push(fifoBytes(frames)));
	let crossings = 0;
	for (let i = 1; i < out.length; i++) { if ((out[i - 1]! < 0) != (out[i]! < 0)) { crossings++; } }
	const seconds = out.length / 44100;
	assert.ok(Math.abs(crossings / 2 / seconds - 1000) < 30, `${crossings / 2 / seconds} Hz`);
});

test("bandwidth: mono 44.1 kHz is 88.2 kB/s of payload plus 12 bytes per 40 ms chunk", () => {
	const packer = new PcmPacker();
	const chunk = packer.push(fifoBytes(ramp(1764)))[0]!;
	const bytesPerChunk = encodePcm({ channels: 1, rate: packer.rate, seq: 1, samples: chunk }).length;
	assert.equal(bytesPerChunk, 12 + 3528);
	assert.equal(bytesPerChunk * 25, 88500); // 25 chunks a second
});

// --- the page's playout ---


test("chunks are scheduled back to back after the buffer, so the analyser hears no gap", () => {
	const playout = new Playout();
	const first = playout.place(10, 0.04, 1);
	assert.ok(Math.abs(first.at - (10 + JITTER_MS / 1000)) < 1e-9);
	let now = 10;
	let end = 10.06 + 0.04;
	for (let seq = 2; seq < 30; seq++) {
		now += 0.04;
		const placed = playout.place(now, 0.04, seq);
		assert.ok(Math.abs(placed.at - end) < 1e-9, `chunk ${seq} starts where the last one ended`);
		end += 0.04;
	}
	assert.equal(playout.restarts, 1);
	assert.equal(playout.missed, 0);
});

test("jitter smaller than the buffer is absorbed: a late chunk still lands on the timeline", () => {
	const playout = new Playout();
	playout.place(0, 0.04, 1); // plays 0.06..0.10
	const late = playout.place(0.05, 0.04, 2); // 50 ms after the first (10 ms late): still before 0.10
	assert.equal(Math.round(late.at * 1000), 100);
	assert.equal(playout.restarts, 1);
});

test("an underrun restarts the timeline with a fresh buffer", () => {
	const playout = new Playout();
	playout.place(0, 0.04, 1);
	const after = playout.place(5, 0.04, 2); // a pause of 5 s (playback paused, nothing was sent)
	assert.ok(Math.abs(after.at - 5.06) < 1e-9);
	assert.equal(playout.restarts, 2);
	assert.equal(playout.missed, 0); // the numbers are contiguous: nothing was lost, the server just had nothing to send
});

test("a burst after a stall: past latency + 250 ms the queue is thrown away and playback restarts with the normal buffer", () => {
	const playout = new Playout();
	const placed = Array.from({ length: 20 }, (_, i) => playout.place(0, 0.04, i + 1)); // 20 chunks (800 ms) arrive at the same moment
	assert.ok(placed.every(p => p.at >= 0.06 - 1e-9 && p.at <= 0.06 + EXTRA_AHEAD_MS / 1000 + 1e-9), "nothing is ever scheduled further ahead than latency + 250 ms");
	assert.equal(placed.filter(p => p.flush).length, playout.resyncs);
	assert.ok(playout.resyncs >= 2 && !placed[0]!.flush, `resyncs ${playout.resyncs}`);
	for (const p of placed.filter(q => q.flush)) { assert.ok(Math.abs(p.at - 0.06) < 1e-9, "a resync starts at now + latency"); }
});

test("after a resync the picture is back at the normal delay (it does not stay at the cap)", () => {
	const playout = new Playout();
	let now = 0;
	let seq = 0;
	for (let i = 0; i < 12; i++) { playout.place(now, 0.04, ++seq); } // a burst: 12 chunks at once
	now += 0.5; // a stall; then the stream goes on at its normal pace
	let lag = 0;
	for (let i = 0; i < 100; i++) { const p = playout.place(now, 0.04, ++seq); lag = p.at - now; now += 0.04; }
	assert.ok(lag <= 0.061, `lag ${lag}`);
});

test("missing sequence numbers are counted, also across the 32 bit wrap", () => {
	const playout = new Playout();
	playout.place(0, 0.04, 10);
	playout.place(0.04, 0.04, 14); // 11, 12, 13 never came
	assert.equal(playout.missed, 3);
	const wrap = new Playout();
	wrap.place(0, 0.04, 0xfffffffe);
	wrap.place(0.04, 0.04, 0xffffffff);
	wrap.place(0.08, 0.04, 0);
	assert.equal(wrap.missed, 0);
	wrap.place(0.12, 0.04, 2);
	assert.equal(wrap.missed, 1);
});

test("reset forgets the timeline and the sequence", () => {
	const playout = new Playout();
	playout.place(1, 0.04, 1);
	playout.reset();
	const again = playout.place(2, 0.04, 99); // a new connection: no gap is reported, a new timeline starts
	assert.ok(Math.abs(again.at - 2.06) < 1e-9);
	assert.equal(playout.missed, 0);
});

// --- the fixed preset ---

test("the preset is the classic hi-fi analyser", () => {
	const o = SPECTRUM_OPTIONS;
	assert.equal(o.bandMode, 6); // 1/3 octave bands
	assert.equal(o.lowestHz, 20);
	assert.equal(o.highestHz, 16000);
	assert.equal(o.smoothingTau, 0.7);
	assert.equal(o.floorDb, -85);
	assert.equal(o.ceilingDb, -25);
	assert.equal(o.windowSize, 4096);
	assert.equal(o.frameRate, 30);
	assert.equal(o.peakHoldMs, 500);
	assert.equal(o.barGapShare, 0.25);
});

test("the hi-fi gradient goes from the top: red, yellow, green, with hard steps", () => {
	const stops = HIFI_GRADIENT.colorStops;
	assert.equal(stops[0]!.pos, 0);
	assert.equal(stops[stops.length - 1]!.pos, 1);
	assert.deepEqual([...stops].map(c => c.pos).sort((x, y) => x - y), stops.map(c => c.pos));
	const colors = stops.map(c => c.color);
	assert.equal(colors[0], "#ff3b30");
	assert.equal(colors[colors.length - 1], "#34c759");
	assert.ok(colors.includes("#ffcc00"));
	assert.equal(GRADIENT_NAME, "hifi");
});
