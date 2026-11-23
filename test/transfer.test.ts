import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Http, TransferEngine, cleanStaleParts, RANGES_SUFFIX } from "../transfer.js";
import type { EngineHooks, EngineOptions, RunOutcome, SyncError, TransferFile } from "../transfer.js";
import { FakeDevice, MiB } from "./fake-device.js";
import type { DeviceOptions } from "./fake-device.js";

function tmp(): string { return fs.mkdtempSync(path.join(os.tmpdir(), "cyp-transfer-")); }

interface Result {
	dir: string;
	outcome: RunOutcome;
	done: string[];
	failed: Map<string, string>;
	bytes: number;
	maxK: number;
	phases: string[];
	ceilings: number[];
	engine: TransferEngine;
	resumed: number;
}

const FAST: Partial<EngineOptions> = {
	probe: false, windowMs: 100, retryBaseMs: 5, rangeThreshold: 1 * MiB, segmentMin: 128 * 1024, segmentMax: 512 * 1024,
	stealMin: 256 * 1024, bufferBytes: 64 * 1024, persistBytes: 256 * 1024, persistMs: 40,
};

// Copies everything the device lists (or `names`) into dir, with the hooks of the real sync reduced to a rename
async function copy(dev: FakeDevice, opts: { dir?: string; names?: string[]; engine?: Partial<EngineOptions>; stopWhen?: (bytes: number) => boolean; timeoutMs?: number; sizeOf?: (name: string, size: number) => number } = {}): Promise<Result> {
	const dir = opts.dir ?? tmp();
	const client = new Http(dev.key, opts.timeoutMs ?? 5000);
	try {
		const listing = JSON.parse(await client.getText(`${dev.url}/api/v1/files`)) as Array<{ name: string; size: number; sha256?: string }>;
		const files: TransferFile[] = listing.filter(f => !opts.names || opts.names.includes(f.name)).map(f => ({
			name: f.name, size: opts.sizeOf ? opts.sizeOf(f.name, f.size) : f.size, sha256: f.sha256 ?? null,
			url: `${dev.url}/api/v1/files/${encodeURIComponent(f.name)}`, part: path.join(dir, f.name + ".part"),
		}));
		const r: Result = { dir, outcome: null as unknown as RunOutcome, done: [], failed: new Map(), bytes: 0, maxK: 0, phases: [], ceilings: [], engine: null as unknown as TransferEngine, resumed: 0 };
		const hooks: EngineHooks = {
			onBytes: n => { r.bytes += n; },
			onStreams: k => { r.maxK = Math.max(r.maxK, k); },
			onCeiling: c => { r.ceilings.push(c); },
			onPhase: p => { r.phases.push(p); },
			onActive: () => {},
			beforeFile: () => {},
			onFileDone: f => { fs.renameSync(f.part, path.join(dir, f.name)); r.done.push(f.name); return "added"; },
			onFileFailed: (f, e) => { r.failed.set(f.name, e.message); },
		};
		r.engine = new TransferEngine(dev.url, client, hooks, {
			maxStreams: 0, isStopped: () => (opts.stopWhen ? opts.stopWhen(r.bytes) : false), log: () => {}, ...FAST, ...opts.engine,
		});
		r.outcome = await r.engine.run(files, b => { r.resumed = b; });
		return r;
	} finally { client.close(); }
}

async function withDevice<T>(o: DeviceOptions, fn: (dev: FakeDevice) => Promise<T>): Promise<T> {
	const dev = await new FakeDevice(o).start();
	try { return await fn(dev); } finally { await dev.stop(); }
}

function same(dev: FakeDevice, dir: string, name: string): boolean {
	return fs.readFileSync(path.join(dir, name)).equals((dev.files.get(name) as { data: Buffer }).data);
}

function leftovers(dir: string): string[] {
	return fs.readdirSync(dir).filter(n => n.endsWith(".part") || n.endsWith(RANGES_SUFFIX));
}

test("many small files: parallel, over kept-alive connections, content identical", async () => {
	await withDevice({ perStreamRate: 2 * MiB }, async dev => {
		for (let i = 0; i < 20; i++) { dev.add(`s${i}.mp3`, 60 * 1024 + i); }
		const r = await copy(dev, { engine: { initialStreams: 4 } });
		assert.equal(r.done.length, 20);
		assert.equal(r.failed.size, 0);
		for (const n of dev.files.keys()) { assert.ok(same(dev, r.dir, n), n); }
		assert.ok(dev.maxInFlight >= 2 && dev.maxInFlight <= 8, `in flight ${dev.maxInFlight}`);
		assert.ok(dev.connections <= 12, `connections ${dev.connections}`); // 20 files + the list over a few sockets
		assert.deepEqual(leftovers(r.dir), []);
		assert.equal(r.bytes, [...dev.files.values()].reduce((s, f) => s + f.data.length, 0));
	});
});

test("an old server (Connection: close, no ranges, no probe, no X-Max-Streams): same files, at most 4 streams", async () => {
	await withDevice({ keepAlive: false, ranges: false, probe: false, maxStreamsHeader: null }, async dev => {
		for (let i = 0; i < 12; i++) { dev.add(`o${i}.mp3`, 50 * 1024); }
		dev.add("big1.flac", 3 * MiB);
		dev.add("big2.flac", 3 * MiB);
		const r = await copy(dev, { engine: { initialStreams: 8, probe: true, probeMs: 100 } });
		assert.equal(r.done.length, 14);
		assert.equal(r.failed.size, 0);
		for (const n of dev.files.keys()) { assert.ok(same(dev, r.dir, n), n); }
		assert.ok(dev.maxInFlight <= 4, `in flight ${dev.maxInFlight}`);
		assert.ok(dev.rangeRequests().length <= 2, "only the first requests of the big files ask for a range; the 200 answer tells that ranges do not work");
		assert.ok(dev.connections >= 14, `one connection per request: ${dev.connections}`);
		assert.deepEqual(leftovers(r.dir), []);
		assert.ok(r.phases.includes("probing")); // the probe was tried, there is no endpoint: no ceiling from it
	});
});

test("X-Max-Streams caps the streams; the setting caps them too", async () => {
	await withDevice({ maxStreamsHeader: 2, perStreamRate: 4 * MiB }, async dev => {
		for (let i = 0; i < 12; i++) { dev.add(`m${i}.mp3`, 300 * 1024); }
		const r = await copy(dev, { engine: { initialStreams: 8 } });
		assert.equal(r.done.length, 12);
		assert.ok(dev.maxInFlight <= 2, `in flight ${dev.maxInFlight}`);
	});
	await withDevice({ perStreamRate: 4 * MiB }, async dev => {
		for (let i = 0; i < 8; i++) { dev.add(`m${i}.mp3`, 200 * 1024); }
		const r = await copy(dev, { engine: { maxStreams: 1 } });
		assert.equal(r.done.length, 8);
		assert.equal(dev.maxInFlight, 1);
	});
});

test("big file with ranges: parallel segments into one preallocated .part, identical content", async () => {
	await withDevice({ perStreamRate: 8 * MiB }, async dev => {
		dev.add("big.flac", 6 * MiB + 12345);
		const r = await copy(dev, { engine: { initialStreams: 4 } });
		assert.deepEqual(r.done, ["big.flac"]);
		assert.ok(same(dev, r.dir, "big.flac"));
		assert.ok(dev.rangeRequests().length >= 4, `range requests ${dev.rangeRequests().length}`);
		assert.ok(dev.rangeRequests().every(q => q.ifRange === null || q.ifRange === (dev.files.get("big.flac") as { etag: string }).etag));
		assert.ok(dev.rangeRequests().slice(1).every(q => q.ifRange !== null), "after the first request every range sends If-Range");
		assert.ok(dev.maxInFlight >= 2, `in flight ${dev.maxInFlight}`);
		assert.deepEqual(leftovers(r.dir), []);
		assert.equal(r.bytes, 6 * MiB + 12345);
	});
});

test("the tail of a big file is split between idle workers (work stealing)", async () => {
	await withDevice({ perStreamRate: 4 * MiB }, async dev => {
		dev.add("tail.flac", 6 * MiB);
		const r = await copy(dev, { engine: { initialStreams: 3, segmentMin: 3 * MiB, segmentMax: 3 * MiB, stealMin: 256 * 1024 } });
		assert.deepEqual(r.done, ["tail.flac"]);
		assert.ok(same(dev, r.dir, "tail.flac"));
		assert.ok(dev.rangeRequests().length >= 3, `two segments, the idle third worker takes half of one: ${dev.rangeRequests().length}`);
	});
});

test("a server that has Accept-Ranges but no strong ETag, or ignores Range: one stream, no range files", async () => {
	for (const o of [{ strongEtag: false }, { rangeAs200: true }] as DeviceOptions[]) {
		await withDevice(o, async dev => {
			dev.add("b.flac", 3 * MiB + 7);
			const r = await copy(dev, { engine: { initialStreams: 4 } });
			assert.deepEqual(r.done, ["b.flac"]);
			assert.ok(same(dev, r.dir, "b.flac"));
			assert.equal(dev.rangeRequests().length, 1);
			assert.deepEqual(leftovers(r.dir), []);
		});
	}
});

test("503 answers: the transfer waits (Retry-After) and finishes; the controller sees them", async () => {
	await withDevice({ fault: q => (q.index < 2 ? { status: 503, retryAfter: "0" } : undefined) }, async dev => {
		for (let i = 0; i < 6; i++) { dev.add(`b${i}.mp3`, 100 * 1024); }
		dev.add("big.flac", 3 * MiB);
		const r = await copy(dev, { engine: { initialStreams: 4 } });
		assert.equal(r.done.length, 7);
		assert.equal(r.failed.size, 0);
		assert.ok(r.outcome.error === null);
		assert.ok(dev.requests.filter(q => q.index >= 2).length > 0);
		for (const n of dev.files.keys()) { assert.ok(same(dev, r.dir, n), n); }
	});
	// a server that allows only 2 files at a time and answers the rest 503
	await withDevice({ limit: 2, perStreamRate: 4 * MiB }, async dev => {
		for (let i = 0; i < 10; i++) { dev.add(`l${i}.mp3`, 200 * 1024); }
		const r = await copy(dev, { engine: { initialStreams: 6 } });
		assert.equal(r.done.length, 10);
		assert.equal(r.failed.size, 0);
		assert.ok(r.maxK >= 1);
	});
});

test("a dropped connection in the middle of a small file: the file is fetched again", async () => {
	await withDevice({ fault: q => (q.index === 0 && q.path.endsWith("d.mp3") ? { dropAfter: 70 * 1024 } : undefined) }, async dev => {
		dev.add("d.mp3", 400 * 1024);
		dev.add("e.mp3", 100 * 1024);
		const r = await copy(dev);
		assert.deepEqual(r.done.sort(), ["d.mp3", "e.mp3"]);
		assert.ok(same(dev, r.dir, "d.mp3"));
		assert.equal(dev.requests.filter(q => q.path.endsWith("d.mp3")).length, 2);
		assert.equal(r.bytes, 500 * 1024); // the failed attempt was rolled back in the byte count
	});
});

test("a dropped connection in the middle of a segment: only the rest of the segment is asked again", async () => {
	await withDevice({ perStreamRate: 16 * MiB, fault: q => (q.index === 0 && q.rangeStart === 2 * MiB ? { dropAfter: 150 * 1024 } : undefined) }, async dev => {
		dev.add("r.flac", 5 * MiB);
		const r = await copy(dev, { engine: { initialStreams: 4, segmentMin: 512 * 1024, segmentMax: 1 * MiB } });
		assert.deepEqual(r.done, ["r.flac"]);
		assert.ok(same(dev, r.dir, "r.flac"));
		const again = dev.rangeRequests().filter(q => q.rangeStart !== null && q.rangeStart > 2 * MiB && q.rangeStart < 2 * MiB + 1 * MiB);
		assert.ok(again.length >= 1, "the retry starts inside the segment, after the bytes that arrived");
		assert.ok(r.bytes === 5 * MiB);
	});
});

test("a server that does not answer: retried, then the run ends with a retryable error and keeps the big part", async () => {
	await withDevice({ fault: q => (q.path.endsWith("stuck.mp3") ? { stall: true } : undefined) }, async dev => {
		dev.add("stuck.mp3", 100 * 1024);
		const r = await copy(dev, { timeoutMs: 200, engine: { initialStreams: 2 } });
		assert.ok(r.outcome.error, "a retryable error ends the run");
		assert.equal((r.outcome.error as SyncError).retryable, true);
		assert.match((r.outcome.error as SyncError).message, /in time|reach/);
		assert.equal(dev.requests.filter(q => q.path.endsWith("stuck.mp3")).length, 4); // first try + 3 retries
		assert.deepEqual(leftovers(r.dir), []);
	});
});

test("a slow server (rate limited) still completes; speed follows the rate", async () => {
	await withDevice({ perStreamRate: 2 * MiB }, async dev => {
		dev.add("slow.mp3", 1 * MiB);
		const t0 = Date.now();
		const r = await copy(dev, { engine: { initialStreams: 1, maxStreams: 1 } });
		const secs = (Date.now() - t0) / 1000;
		assert.deepEqual(r.done, ["slow.mp3"]);
		assert.ok(secs >= 0.35 && secs < 3, String(secs));
	});
});

test("404 fails that file only; the others are copied", async () => {
	await withDevice({}, async dev => {
		dev.add("ok1.mp3", 50000);
		dev.add("gone.mp3", 50000);
		dev.add("ok2.mp3", 50000);
		const files = dev.files;
		const gone = files.get("gone.mp3") as { data: Buffer; etag: string };
		const r = await copy(dev, {
			engine: { initialStreams: 2 },
			sizeOf: (n, s) => { if (n == "gone.mp3") { files.delete("gone.mp3"); } return s; },
		});
		assert.deepEqual(r.done.sort(), ["ok1.mp3", "ok2.mp3"]);
		assert.match(r.failed.get("gone.mp3") ?? "", /404/);
		assert.ok(r.outcome.error === null);
		assert.equal(gone.data.length, 50000);
	});
});

test("size mismatch (listing says more than the server sends) fails the file and removes the part", async () => {
	await withDevice({}, async dev => {
		dev.add("short.mp3", 100000);
		dev.add("long.flac", 2 * MiB);
		const r = await copy(dev, { sizeOf: (n, s) => n == "short.mp3" ? s + 10 : s });
		assert.match(r.failed.get("short.mp3") ?? "", /size mismatch/);
		assert.deepEqual(r.done, ["long.flac"]);
		assert.deepEqual(leftovers(r.dir), []);
	});
});

test("SHA-256 from the listing is verified (small file on the fly, big file after the ranges)", async () => {
	await withDevice({ sha: "good" }, async dev => {
		dev.add("a.mp3", 200000);
		dev.add("b.flac", 3 * MiB);
		const r = await copy(dev, { engine: { initialStreams: 3 } });
		assert.deepEqual(r.done.sort(), ["a.mp3", "b.flac"], JSON.stringify([...r.failed]));
		assert.equal(r.failed.size, 0);
	});
	await withDevice({ sha: "wrong" }, async dev => {
		dev.add("a.mp3", 200000);
		dev.add("b.flac", 3 * MiB);
		const r = await copy(dev, { engine: { initialStreams: 3 } });
		assert.equal(r.done.length, 0);
		assert.match(r.failed.get("a.mp3") ?? "", /checksum mismatch/);
		assert.match(r.failed.get("b.flac") ?? "", /checksum mismatch/);
		assert.deepEqual(leftovers(r.dir), []);
		assert.equal(r.bytes, 0, "the bytes of the failed files are taken back");
	});
});

test("stop: small files leave no .part; the run reports stopped", async () => {
	await withDevice({ perStreamRate: 1 * MiB }, async dev => {
		for (let i = 0; i < 6; i++) { dev.add(`p${i}.mp3`, 500 * 1024); }
		const r = await copy(dev, { engine: { initialStreams: 2 }, stopWhen: b => b >= 300 * 1024 });
		assert.ok(r.outcome.stopped);
		assert.ok(r.done.length < 6);
		assert.deepEqual(leftovers(r.dir), []);
	});
});

test("resume: a stopped big file keeps .part and the range map; the next run asks only for the missing parts", async () => {
	await withDevice({ perStreamRate: 4 * MiB }, async dev => {
		dev.add("res.flac", 8 * MiB);
		const dir = tmp();
		const first = await copy(dev, { dir, engine: { initialStreams: 2 }, stopWhen: b => b >= 3 * MiB });
		assert.ok(first.outcome.stopped);
		assert.ok(fs.existsSync(path.join(dir, "res.flac.part")));
		const meta = JSON.parse(fs.readFileSync(path.join(dir, "res.flac.part" + RANGES_SUFFIX), "utf8")) as { done: number[][]; size: number; etag: string };
		assert.equal(meta.size, 8 * MiB);
		assert.ok(meta.done.length >= 1 && meta.done[0]?.[0] === 0);
		const have = meta.done.reduce((s, [a, b]) => s + (b as number) - (a as number), 0);
		assert.ok(have > 0 && have < 8 * MiB);
		assert.equal(fs.statSync(path.join(dir, "res.flac.part")).size, 8 * MiB, "preallocated");

		cleanStaleParts(dir); // what the sync does at the start of a run: a valid .part is kept
		assert.ok(fs.existsSync(path.join(dir, "res.flac.part")));

		const before = dev.requests.length;
		const second = await copy(dev, { dir, engine: { initialStreams: 2 } });
		assert.deepEqual(second.done, ["res.flac"]);
		assert.ok(same(dev, dir, "res.flac"));
		assert.equal(second.resumed, have);
		const asked = dev.requests.slice(before).filter(q => q.rangeStart !== null);
		assert.ok(asked.length > 0 && asked.every(q => (q.rangeStart as number) > 0), "no request starts at 0 again");
		assert.ok(first.bytes - 0 + second.bytes - second.resumed <= 8 * MiB + 2 * 64 * 1024 + 1 * MiB, "about 8 MiB crossed the wire in total");
		assert.deepEqual(leftovers(dir), []);
	});
});

test("resume: the file changed on the server (new ETag): the old part is dropped and the new file comes whole", async () => {
	await withDevice({ perStreamRate: 4 * MiB }, async dev => {
		dev.add("chg.flac", 6 * MiB, 1);
		const dir = tmp();
		const first = await copy(dev, { dir, engine: { initialStreams: 2 }, stopWhen: b => b >= 2 * MiB });
		assert.ok(first.outcome.stopped);
		assert.ok(fs.existsSync(path.join(dir, "chg.flac.part" + RANGES_SUFFIX)));
		const fresh = dev.add("chg.flac", 6 * MiB, 2); // same size, other content and ETag
		const second = await copy(dev, { dir, engine: { initialStreams: 2 } });
		assert.deepEqual(second.done, ["chg.flac"]);
		assert.ok(fs.readFileSync(path.join(dir, "chg.flac")).equals(fresh));
		assert.deepEqual(leftovers(dir), []);
		assert.equal(second.bytes, 6 * MiB, "the bytes of the dropped part are taken back from the count");
	});
});

test("resume: a part with a different size or a broken range file is not trusted", async () => {
	await withDevice({}, async dev => {
		dev.add("x.flac", 3 * MiB);
		const dir = tmp();
		fs.writeFileSync(path.join(dir, "x.flac.part"), Buffer.alloc(3 * MiB, 1));
		fs.writeFileSync(path.join(dir, "x.flac.part" + RANGES_SUFFIX), "{ not json");
		const r = await copy(dev, { dir });
		assert.deepEqual(r.done, ["x.flac"]);
		assert.ok(same(dev, dir, "x.flac"));
		assert.equal(r.resumed, 0);
	});
});

test("cleanStaleParts keeps a .part with a range map, removes the rest and parts older than 7 days", () => {
	const dir = tmp();
	fs.mkdirSync(path.join(dir, "Album"));
	const w = (n: string, c = "x"): void => { fs.writeFileSync(path.join(dir, n), c); };
	w("keep.flac.part");
	w("keep.flac.part" + RANGES_SUFFIX, JSON.stringify({ done: [[0, 5]] }));
	w("lonely.mp3.part");
	w("Album/orphan.flac.part" + RANGES_SUFFIX, "{}");
	w("old.flac.part");
	w("old.flac.part" + RANGES_SUFFIX, JSON.stringify({ done: [] }));
	w("bad.flac.part");
	w("bad.flac.part" + RANGES_SUFFIX, "garbage");
	w("song.mp3");
	cleanStaleParts(dir, Date.now(), 7 * 24 * 3600 * 1000);
	assert.deepEqual(fs.readdirSync(dir).sort(), ["Album", "keep.flac.part", "keep.flac.part" + RANGES_SUFFIX, "old.flac.part", "old.flac.part" + RANGES_SUFFIX, "song.mp3"].sort());
	cleanStaleParts(dir, Date.now() + 8 * 24 * 3600 * 1000, 7 * 24 * 3600 * 1000);
	assert.deepEqual(fs.readdirSync(dir).sort(), ["Album", "song.mp3"]);
});

test("probe: measures one and more streams against /api/probe; no probe endpoint gives null", async () => {
	await withDevice({ globalRate: 16 * MiB }, async dev => {
		const client = new Http(dev.key, 5000);
		try {
			const engine = new TransferEngine(dev.url, client, {} as EngineHooks, { maxStreams: 0, isStopped: () => false, log: () => {}, probeMs: 250 });
			const m = await engine.measure();
			assert.ok(m, "probe available");
			assert.ok(m.rates.length >= 1 && m.rates[0]?.[0] === 1);
			assert.ok(m.cNet > 1 * MiB && m.cNet < 100 * MiB, String(m.cNet));
			assert.ok(m.k0 >= 1 && m.k0 <= 8);
			assert.ok(dev.probeBytes > 0);
		} finally { client.close(); }
	});
	await withDevice({ probe: false }, async dev => {
		const client = new Http(dev.key, 5000);
		try {
			const engine = new TransferEngine(dev.url, client, {} as EngineHooks, { maxStreams: 0, isStopped: () => false, log: () => {}, probeMs: 100 });
			assert.equal(await engine.measure(), null);
		} finally { client.close(); }
	});
});

test("a big plan probes first (phase probing, then copying) and reports the ceiling", async () => {
	await withDevice({ globalRate: 16 * MiB }, async dev => {
		for (let i = 0; i < 5; i++) { dev.add(`f${i}.mp3`, 200 * 1024); }
		const r = await copy(dev, { engine: { probe: true, probeMs: 200 } });
		assert.deepEqual(r.phases.slice(0, 2), ["probing", "copying"]);
		assert.equal(r.done.length, 5);
		assert.ok(r.ceilings.length >= 1 && (r.ceilings[0] as number) > 0);
	});
});

test("controller on a link where one stream gets 2 MiB/s and the link 8 MiB/s: the engine ramps up from 1 stream", async () => {
	await withDevice({ perStreamRate: 2 * MiB, globalRate: 8 * MiB }, async dev => {
		for (let i = 0; i < 24; i++) { dev.add(`c${i}.mp3`, 512 * 1024); }
		const t0 = Date.now();
		const r = await copy(dev, { engine: { initialStreams: 1, windowMs: 150 } });
		const secs = (Date.now() - t0) / 1000;
		assert.equal(r.done.length, 24);
		assert.ok(r.maxK >= 3, `streams reached ${r.maxK}`);
		assert.ok(dev.maxInFlight >= 3, `in flight ${dev.maxInFlight}`);
		assert.ok(secs < 12 / 2 * 0.75, `12 MiB took ${secs} s; one stream would need 6 s`);
	});
});

test("wrong key: the file list is refused (not retryable)", async () => {
	await withDevice({}, async dev => {
		const client = new Http("wrong".repeat(5), 2000);
		try {
			await assert.rejects(client.getText(`${dev.url}/api/v1/files`), (e: SyncError) => !e.retryable && /rejected the key/.test(e.message));
		} finally { client.close(); }
	});
});
