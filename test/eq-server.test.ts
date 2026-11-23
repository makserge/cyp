import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as eq from "../eq.js";
import { BANDS, flatSettings } from "../eq-math.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyp-eq-"));
process.env["EQ_SETTINGS"] = path.join(dir, "eq.json");

function scontrols(): string {
	return BANDS.map(b => `Simple mixer control '${b.control}',0`).join("\n");
}

test("amixer is called with fixed argument arrays and values from the table only", async () => {
	const calls: { cmd: string; args: string[] }[] = [];
	eq.setRunner(async (cmd, args) => { calls.push({ cmd, args }); return args.includes("scontrols") ? scontrols() : ""; });
	const result = await eq.apply({ ...flatSettings(), enabled: true, bands: [12, 0, 0, 0, 0, 0, 0, 0, 0, -12], balance: 50 });
	assert.equal(result.applied, true);
	const sets = calls.filter(c => c.args.includes("sset"));
	assert.equal(sets.length, 10);
	for (const c of sets) {
		assert.equal(c.cmd, "amixer");
		assert.equal(c.args.length, 5);
		assert.deepEqual(c.args.slice(0, 3), ["-D", "equal", "sset"]);
		assert.ok(BANDS.some(b => b.control == c.args[3]));
		assert.match(c.args[4] ?? "", /^\d{1,3}%,\d{1,3}%$/);
	}
	assert.equal(sets[0]?.args[4], "50%,83%"); // +12 dB: left -24 dB + 12 = -12 dB (50 %), right +12 dB (83 %)
	assert.equal(sets[1]?.args[4], "33%,67%"); // 0 dB: left -24 dB (33 %), right 0 dB (67 %)
	assert.equal(sets[9]?.args[4], "17%,50%"); // -12 dB
});

test("exact amixer values: flat, preamp -12/+12, balance +-100, the owner's saved curve", async () => {
	const values = async (settings: Parameters<typeof eq.apply>[0]): Promise<string[]> => {
		const calls: string[][] = [];
		eq.setRunner(async (_cmd, args) => { calls.push(args); return args.includes("scontrols") ? scontrols() : ""; });
		await eq.apply(settings);
		return calls.filter(c => c.includes("sset")).map(c => c[4] ?? "");
	};
	const on = { ...flatSettings(), enabled: true };
	assert.deepEqual(new Set(await values({ ...on })), new Set(["67%,67%"]));
	assert.deepEqual(new Set(await values({ ...on, enabled: false, preamp: 12, balance: 100 })), new Set(["67%,67%"]));
	assert.deepEqual(new Set(await values({ ...on, preamp: -12 })), new Set(["50%,50%"]));
	assert.deepEqual(new Set(await values({ ...on, preamp: 12 })), new Set(["83%,83%"]));
	assert.deepEqual(new Set(await values({ ...on, balance: 100 })), new Set(["0%,67%"]));
	assert.deepEqual(new Set(await values({ ...on, balance: -100 })), new Set(["67%,0%"]));
	assert.deepEqual(new Set(await values({ ...on, balance: -50 })), new Set(["67%,33%"]));
	const owner = await values({ ...on, preamp: -5.5, balance: 100, bands: [12, 6, 0, 0, 0, 0, 0, 0, 0, -12] });
	assert.deepEqual([owner[0], owner[1], owner[2], owner[9]], ["9%,76%", "1%,67%", "0%,59%", "0%,42%"]);
});

test("a missing amixer gives a clear message and nothing is applied", async () => {
	eq.setRunner(async () => { const e: NodeJS.ErrnoException = new Error("spawn amixer ENOENT"); e.code = "ENOENT"; throw e; });
	const result = await eq.apply({ ...flatSettings(), enabled: true });
	assert.equal(result.applied, false);
	assert.match(result.message, /amixer was not found/);
	assert.match(result.message, /libasound2-plugin-equal/);
	const view = await eq.view(false, "");
	assert.equal(view.available, false);
});

test("a device that is not alsaequal is reported", async () => {
	eq.setRunner(async () => "Simple mixer control 'Master',0");
	const state = await eq.check(true);
	assert.equal(state.ok, false);
	assert.match(state.message, /alsaequal/);
});

test("an unknown PCM is explained with the asound.conf hint", async () => {
	eq.setRunner(async () => { const e: NodeJS.ErrnoException & { stderr?: string } = new Error("failed"); e.stderr = "amixer: Mixer attach equal error: No such file or directory"; throw e; });
	const state = await eq.check(true);
	assert.equal(state.ok, false);
	assert.match(state.message, /asound\.conf/);
});

test("the device name from the environment is checked", () => {
	process.env["EQ_DEVICE"] = "equal; reboot";
	assert.throws(() => eq.eqDevice());
	process.env["EQ_DEVICE"] = "plug:equal";
	assert.equal(eq.eqDevice(), "plug:equal");
	delete process.env["EQ_DEVICE"];
	assert.equal(eq.eqDevice(), "equal");
});

test("saved settings are loaded again", () => {
	fs.writeFileSync(process.env["EQ_SETTINGS"] ?? "", JSON.stringify({ enabled: true, preamp: -3, balance: 0, bands: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }));
	assert.deepEqual(eq.loadEq().bands, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
	fs.writeFileSync(process.env["EQ_SETTINGS"] ?? "", "not json");
	assert.equal(eq.loadEq().enabled, false);
});
