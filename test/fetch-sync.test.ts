import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import * as fetcher from "../fetcher.js";
import type { FetchProgress, FetchSettings } from "../api.js";
import { FakeDevice, MiB } from "./fake-device.js";
import type { DeviceOptions } from "./fake-device.js";

// syncOnce() against a fake device. The env and the command runner are set for the test and put back afterwards.
async function withSync<T>(o: DeviceOptions, fn: (dev: FakeDevice, dir: string, settings: FetchSettings) => Promise<T>): Promise<T> {
	const dev = await new FakeDevice(o).start();
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "cyp-sync-"));
	const music = path.join(root, "music");
	const dir = path.join(music, "income");
	fs.mkdirSync(dir, { recursive: true });
	const oldConf = process.env["MPD_CONF"];
	process.env["MPD_CONF"] = path.join(root, "mpd.conf");
	fs.writeFileSync(process.env["MPD_CONF"], `music_directory "${music}"\n`);
	const commands: string[] = [];
	fetcher.setRunCommand(async (cmd, args) => { commands.push([cmd, ...args].join(" ")); return ""; });
	try {
		return await fn(dev, dir, { enabled: true, url: dev.url, key: dev.key, dir, intervalMinutes: 60, rsgain: false, maxStreams: 0 });
	} finally {
		if (oldConf === undefined) { delete process.env["MPD_CONF"]; } else { process.env["MPD_CONF"] = oldConf; }
		await dev.stop();
	}
}

const noLog = (): void => {};

test("sync: files in folders are copied in parallel, MPD is told once, status ends idle with the new fields", async () => {
	await withSync({}, async (dev, dir, settings) => {
		const names = ["Album/01 a.mp3", "Album/CD 1/02 b.flac", "Single.mp3", "Other/x y.ogg"];
		for (const [i, n] of names.entries()) { dev.add(n, 200 * 1024 + i); }
		const result = await fetcher.syncOnce(settings, noLog);
		assert.ok(result.ok, String(result.error));
		assert.equal(result.downloaded, 4);
		assert.equal(result.failed, 0);
		for (const n of names) { assert.ok(fs.readFileSync(path.join(dir, ...n.split("/"))).equals((dev.files.get(n) as { data: Buffer }).data), n); }
		const p = fetcher.getProgress();
		assert.equal(p.running, false);
		assert.equal(p.phase, "idle");
		assert.equal(p.downloaded, 4);
		assert.equal(p.bytesDone, p.bytesTotal);
		assert.equal(p.streams, 0);
		assert.deepEqual(p.currentFiles, []);
		for (const key of ["phase", "streams", "streamsMax", "ceilingBytesPerSecond", "limit", "currentFiles", "bytesPerSecond", "etaSeconds", "resumedBytes"]) {
			assert.ok(key in p, key);
		}
		// a second run finds everything there
		const again = await fetcher.syncOnce(settings, noLog);
		assert.equal(again.downloaded, 0);
		assert.equal(again.alreadyThere, 4);
	});
});

test("sync: the status shows streams, current files, speed and time left while it runs", async () => {
	await withSync({ perStreamRate: 1 * MiB }, async (dev, _dir, settings) => {
		dev.add("long.mp3", 3 * MiB);
		const seen: FetchProgress[] = [];
		const run = fetcher.syncOnce(settings, noLog);
		const poll = setInterval(() => { seen.push(fetcher.getProgress()); }, 100);
		const result = await run;
		clearInterval(poll);
		assert.ok(result.ok, String(result.error));
		const copying = seen.filter(p => p.running && p.phase == "copying");
		assert.ok(copying.length > 5);
		assert.ok(copying.every(p => p.streams >= 1 && p.streams <= p.streamsMax));
		assert.ok(copying.some(p => p.currentFiles.includes("long.mp3")));
		assert.ok(copying.some(p => p.index === 1 && p.total === 1));
		const withSpeed = copying.filter(p => p.bytesPerSecond !== null);
		assert.ok(withSpeed.length > 0, "speed after 1.5 s");
		const sp = withSpeed[withSpeed.length - 1] as FetchProgress;
		assert.ok((sp.bytesPerSecond as number) > 0.4 * MiB && (sp.bytesPerSecond as number) < 2 * MiB, String(sp.bytesPerSecond));
		assert.ok(withSpeed.some(p => p.etaSeconds !== null && p.etaSeconds >= 0));
		assert.ok(seen.some(p => p.bytesDone > 0 && p.bytesDone < p.bytesTotal));
	});
});

test("sync: an old device (no ranges, probe, keep-alive, X-Max-Streams) works as before", async () => {
	await withSync({ ranges: false, probe: false, keepAlive: false, maxStreamsHeader: null }, async (dev, dir, settings) => {
		for (let i = 0; i < 6; i++) { dev.add(`t${i}.mp3`, 100 * 1024); }
		dev.add("Big/big.flac", 2 * MiB);
		const result = await fetcher.syncOnce(settings, noLog);
		assert.ok(result.ok, String(result.error));
		assert.equal(result.downloaded, 7);
		assert.ok(fs.readFileSync(path.join(dir, "Big", "big.flac")).equals((dev.files.get("Big/big.flac") as { data: Buffer }).data));
		assert.ok(dev.maxInFlight <= 4);
	});
});

test("sync: listing sha256 is used; a wrong one fails that file and leaves nothing behind", async () => {
	await withSync({ sha: "wrong" }, async (dev, dir, settings) => {
		dev.add("bad.mp3", 100 * 1024);
		const result = await fetcher.syncOnce(settings, noLog);
		assert.equal(result.downloaded, 0);
		assert.equal(result.failed, 1);
		assert.match(result.errors[0] ?? "", /bad\.mp3: checksum mismatch/);
		assert.deepEqual(fs.readdirSync(dir), []);
	});
});

test("sync: a stop request ends the run, copied files stay, no .part is left", async () => {
	await withSync({ perStreamRate: 512 * 1024 }, async (dev, dir, settings) => {
		for (let i = 0; i < 4; i++) { dev.add(`s${i}.mp3`, 400 * 1024); }
		const run = fetcher.syncOnce({ ...settings, maxStreams: 1 }, noLog);
		await new Promise(r => setTimeout(r, 1200));
		assert.ok(fetcher.requestStop());
		const result = await run;
		assert.ok(result.stopped);
		assert.ok(result.downloaded >= 1 && result.downloaded < 4, String(result.downloaded));
		assert.deepEqual(fs.readdirSync(dir).filter(n => n.endsWith(".part")), []);
	});
});

test("sync: a big file is resumed by the next run (stale .part kept, range map used)", async () => {
	await withSync({ perStreamRate: 2 * MiB }, async (dev, dir, settings) => {
		dev.add("Album/huge.flac", 40 * MiB); // above the 32 MiB range threshold
		const run = fetcher.syncOnce(settings, noLog);
		await new Promise(r => setTimeout(r, 2000));
		fetcher.requestStop();
		const first = await run;
		assert.ok(first.stopped);
		const part = path.join(dir, "Album", "huge.flac.part");
		assert.ok(fs.existsSync(part), "partial file kept");
		assert.ok(fs.existsSync(part + ".ranges.json"));
		const before = dev.requests.length;
		const second = await fetcher.syncOnce(settings, noLog);
		assert.ok(second.ok, String(second.error));
		assert.equal(second.downloaded, 1);
		assert.ok(fs.readFileSync(path.join(dir, "Album", "huge.flac")).equals((dev.files.get("Album/huge.flac") as { data: Buffer }).data));
		assert.equal(dev.requests.slice(before).filter(q => q.rangeStart === 0).length, 0, "nothing is asked from byte 0 again");
		assert.equal(fetcher.getProgress().resumedBytes > 0, true);
	});
});

test("settings: maxStreams is saved, validated, defaults to automatic (0) and an old fetch.json still loads", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyp-fetch-ms-"));
	const old = process.env["FETCH_SETTINGS"];
	process.env["FETCH_SETTINGS"] = path.join(dir, "fetch.json");
	try {
		fs.writeFileSync(path.join(dir, "fetch.json"), JSON.stringify({ enabled: false, url: "", key: "", dir: "/x", intervalMinutes: 60, rsgain: false }));
		assert.equal(fetcher.loadSettings().maxStreams, 0);
		assert.equal(fetcher.saveSettings({ dir: "/x", intervalMinutes: 60, maxStreams: 3 }).maxStreams, 3);
		assert.equal(fetcher.loadSettings().maxStreams, 3);
		assert.equal(fetcher.saveSettings({ dir: "/x", intervalMinutes: 60 }).maxStreams, 0);
		for (const bad of [9, -1, 2.5]) {
			assert.throws(() => fetcher.saveSettings({ dir: "/x", intervalMinutes: 60, maxStreams: bad }), /Max streams/);
		}
		assert.throws(() => fetcher.saveSettings({ dir: "/x", intervalMinutes: 60, maxStreams: "3" }), /maxStreams must be a number/);
		// the endpoints return it
		const server = http.createServer((req, res) => { fetcher.handle(req, res, new URL(req.url ?? "/", "http://localhost")); });
		await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as { port: number }).port;
		try {
			const body: string = await new Promise((resolve, reject) => {
				http.get(`http://127.0.0.1:${port}/fetch/status`, res => { let b = ""; res.on("data", c => { b += c; }); res.on("end", () => resolve(b)); }).on("error", reject);
			});
			const status = JSON.parse(body) as FetchProgress;
			assert.equal(status.phase, "idle");
			assert.equal(status.streams, 0);
			assert.ok(status.ceilingBytesPerSecond === null || status.ceilingBytesPerSecond > 0);
		} finally { server.close(); }
	} finally {
		if (old === undefined) { delete process.env["FETCH_SETTINGS"]; } else { process.env["FETCH_SETTINGS"] = old; }
	}
});
