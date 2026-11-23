import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import * as eq from "../eq.js";
import { BANDS, DEFAULT_SCALE, bandValues, dbToPercent, flatSettings, scaleFromEnv } from "../eq-math.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyp-eqhttp-"));
const goodFile = path.join(dir, "eq.json");
process.env["EQ_SETTINGS"] = goodFile;

function scontrols(): string {
	return BANDS.map(b => `Simple mixer control '${b.control}',0`).join("\n");
}

interface Answer { status: number; json: { view: { available: boolean; applied: boolean; message: string } } }

async function call(method: string, url: string, body?: unknown): Promise<Answer> {
	const server = http.createServer((req, res) => { if (!eq.handle(req, res, new URL(req.url ?? "/", "http://localhost"))) { res.statusCode = 404; res.end("{}"); } });
	await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	try {
		return await new Promise<Answer>((resolve, reject) => {
			const req = http.request({ host: "127.0.0.1", port, path: url, method, headers: { "Content-Type": "application/json" } }, res => {
				let text = "";
				res.on("data", c => { text += c; });
				res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) }));
			});
			req.on("error", reject);
			req.end(body === undefined ? undefined : JSON.stringify(body));
		});
	} finally { server.close(); }
}

test("an invalid EQ_DEVICE does not crash GET /eq: it answers with 'not available'", async () => {
	eq.setRunner(async () => "");
	process.env["EQ_DEVICE"] = "equal; reboot";
	try {
		assert.match(eq.problem(), /EQ_DEVICE/);
		const r = await call("GET", "/eq");
		assert.equal(r.status, 200);
		assert.equal(r.json.view.available, false);
		assert.match(r.json.view.message, /EQ_DEVICE/);
		assert.equal((await eq.view(false, "")).available, false);
	} finally { delete process.env["EQ_DEVICE"]; }
	assert.equal(eq.problem(), "");
});

test("when eq.json cannot be saved, /eq/reset and POST /eq answer (no crash) and the curve is still applied", async () => {
	const calls: string[][] = [];
	eq.setRunner(async (_cmd, args) => { calls.push(args); return args.includes("scontrols") ? scontrols() : ""; });
	process.env["EQ_SETTINGS"] = path.join(dir, "no-such-folder", "eq.json");
	try {
		const reset = await call("POST", "/eq/reset", {});
		assert.equal(reset.status, 200);
		assert.match(reset.json.view.message, /could not be saved/);
		assert.equal(reset.json.view.applied, true);
		calls.length = 0;
		const post = await call("POST", "/eq", { enabled: true, bands: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] });
		assert.equal(post.status, 200);
		assert.equal(post.json.view.applied, true);
		assert.match(post.json.view.message, /could not be saved/);
		assert.equal(calls.filter(c => c.includes("sset")).length, 10);
	} finally { process.env["EQ_SETTINGS"] = goodFile; }
});

test("a good save is atomic and read back", async () => {
	eq.setRunner(async (_cmd, args) => args.includes("scontrols") ? scontrols() : "");
	const r = await call("POST", "/eq", { enabled: true, preamp: -2 });
	assert.equal(r.status, 200);
	assert.equal(eq.loadEq().preamp, -2);
	assert.deepEqual(fs.readdirSync(dir).filter(n => n.endsWith(".tmp")), []);
});

test("the dB to percent mapping is configurable (measured values from amixer)", () => {
	assert.deepEqual(scaleFromEnv({}), DEFAULT_SCALE);
	const measured = scaleFromEnv({ EQ_ZERO_PERCENT: "70", EQ_PERCENT_PER_DB: "1" });
	assert.equal(dbToPercent(0, measured), 70);
	assert.equal(dbToPercent(12, measured), 82);
	assert.equal(dbToPercent(-12, measured), 58);
	assert.equal(dbToPercent(12, scaleFromEnv({ EQ_ZERO_PERCENT: "95", EQ_PERCENT_PER_DB: "3" })), 100); // clamped
	assert.equal(bandValues({ ...flatSettings(), enabled: false }, measured)[0]?.left, 70);
	assert.equal(bandValues({ ...flatSettings(), enabled: true, bands: [6, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, measured)[0]?.left, 76);
	for (const bad of [{ EQ_ZERO_PERCENT: "abc" }, { EQ_ZERO_PERCENT: "101" }, { EQ_PERCENT_PER_DB: "0" }, { EQ_PERCENT_PER_DB: "-2" }, { EQ_PERCENT_PER_DB: "1e3" }]) {
		assert.deepEqual(scaleFromEnv(bad), DEFAULT_SCALE);
	}
	assert.equal(dbToPercent(12), 83); // the default: -48..+24 dB
});

test("EQ_PERCENT_PER_DB / EQ_ZERO_PERCENT reach amixer", async () => {
	const calls: string[][] = [];
	eq.setRunner(async (_cmd, args) => { calls.push(args); return args.includes("scontrols") ? scontrols() : ""; });
	process.env["EQ_ZERO_PERCENT"] = "70";
	process.env["EQ_PERCENT_PER_DB"] = "1";
	try {
		await eq.apply({ ...flatSettings(), enabled: true, bands: [10, 0, 0, 0, 0, 0, 0, 0, 0, 0] });
		const first = calls.find(c => c.includes("sset"));
		assert.equal(first?.[4], "80%,80%");
	} finally { delete process.env["EQ_ZERO_PERCENT"]; delete process.env["EQ_PERCENT_PER_DB"]; }
});
