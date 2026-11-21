// ALSA equaliser: sets the bands of the alsaequal plugin with amixer.
// amixer is started with execFile and a fixed argument list (no shell). Control names come from the fixed
// list in eq-math.ts, the values are whole numbers 0..100 built here, and the device name comes from the
// environment and is checked against a strict pattern, so nothing a client sends can reach a command line.
// The last settings are kept in eq.json and applied again when the server starts.
import * as fs from "fs";
import * as path from "path";
import * as http from "http";
import { execFile } from "child_process";
import { BANDS, PRESETS, bandValues, flatSettings, validateEq, clamp, dbToPercent, pluginRangeDb, scaleFromEnv, BALANCE_MAX_DB, CLIP_RISK_DB } from "./eq-math.js";
import type { EqSettings } from "./eq-math.js";
import { writeFileAtomic } from "./fs-safe.js";
import type { EqResult, EqView } from "./api.js";

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._:=,-]{0,39}$/;
const AMIXER_TIMEOUT_MS = 5000;

type Runner = (cmd: string, args: string[]) => Promise<string>;

// Replaceable for tests
let run: Runner = (cmd, args) => new Promise((resolve, reject) => {
	execFile(cmd, args, { timeout: AMIXER_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
		if (error) {
			const e = error as unknown as NodeJS.ErrnoException & { stderr?: string };
			e.stderr = String(stderr || "");
			reject(e);
		} else {
			resolve(String(stdout));
		}
	});
});

export function setRunner(fn: Runner): void { run = fn; }

function envName(name: string, fallback: string): string {
	const value = process.env[name];
	if (value === undefined || value === "") { return fallback; }
	if (!SAFE_NAME.test(value)) { throw new Error(`${name} contains characters that are not allowed`); }
	return value;
}

// ALSA device of the equaliser (the pcm/ctl "equal" of asound.conf)
export function eqDevice(): string { return envName("EQ_DEVICE", "equal"); }

// The device name for messages: never throws (an invalid EQ_DEVICE is reported by problem())
function deviceForMessage(): string {
	try { return eqDevice(); } catch (e) { return "(invalid EQ_DEVICE)"; }
}

// What is wrong with the environment settings of the equaliser, or "" (checked at start and by every check())
export function problem(): string {
	try {
		eqDevice();
		envName("EQ_CONTROL_DEVICE", "default");
		return "";
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

// the mapping of dB to the percent of alsaequal (EQ_ZERO_PERCENT, EQ_PERCENT_PER_DB; see README)
function scale() { return scaleFromEnv(process.env); }

// Optional separate ALSA controls (e.g. a softvol control) for the preamp and for the balance.
// Without them the preamp shifts all bands and the balance lowers one channel of every band.
function optionalControl(name: string): string {
	const value = process.env[name];
	return value && SAFE_NAME.test(value) ? value : "";
}

function optionalRange(): [number, number] {
	const match = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(process.env["EQ_PREAMP_RANGE_DB"] ?? "");
	const min = match ? Number(match[1]) : -24;
	const max = match ? Number(match[2]) : 0;
	return min < max ? [min, max] : [-24, 0];
}

function settingsFile(): string {
	return process.env["EQ_SETTINGS"] || path.join(__dirname, "eq.json");
}

export function loadEq(): EqSettings {
	try {
		return validateEq(JSON.parse(fs.readFileSync(settingsFile(), "utf8")));
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code != "ENOENT") { console.log("equaliser: eq.json is not readable, flat curve used:", String(e)); }
		return flatSettings(); // nothing saved yet, or not readable
	}
}

// Atomic (temp file + rename). Throws when the file cannot be written: callers report it, they do not crash
export function saveEq(settings: EqSettings): void {
	writeFileAtomic(settingsFile(), JSON.stringify(settings, null, 2));
}

// A readable message for the page when amixer or the plugin is missing
function explain(error: unknown): string {
	const e = error as NodeJS.ErrnoException & { stderr?: string };
	if (e.code === "ENOENT") {
		return "amixer was not found. Install it (Debian: sudo apt install alsa-utils libasound2-plugin-equal), see README, section ALSA equaliser.";
	}
	const text = `${e.stderr ?? ""} ${e.message ?? ""}`.trim();
	if (/Unknown PCM|Invalid card|Mixer attach|cannot find card|No such file/i.test(text)) {
		return `The ALSA device "${deviceForMessage()}" is not available: install libasound2-plugin-equal and define pcm.equal / ctl.equal in /etc/asound.conf (see README, section ALSA equaliser). amixer said: ${text.slice(0, 200)}`;
	}
	return `amixer failed: ${text.slice(0, 300)}`;
}

let availability: { at: number; ok: boolean; message: string } | null = null;

// Is the equaliser usable? (amixer present and the device answers). Cached for a few seconds.
export async function check(force = false): Promise<{ ok: boolean; message: string }> {
	const wrong = problem();
	if (wrong) { return { ok: false, message: wrong }; } // not cached: fixing the environment takes effect at once
	if (!force && availability && Date.now() - availability.at < 5000) { return availability; }
	let result: { ok: boolean; message: string };
	try {
		const out = await run("amixer", ["-D", eqDevice(), "scontrols"]);
		const missing = BANDS.filter(b => !out.includes(`'${b.control}'`));
		result = missing.length == 0
			? { ok: true, message: "" }
			: { ok: false, message: `The ALSA device "${eqDevice()}" has no equaliser bands: it is probably not the alsaequal plugin (missing "${missing[0]?.control}").` };
	} catch (error) {
		result = { ok: false, message: explain(error) };
	}
	availability = { at: Date.now(), ...result };
	return result;
}

// amixer calls are serialised, so two quick changes of the page never interleave
let queue: Promise<unknown> = Promise.resolve();

async function sset(device: string, control: string, left: number, right: number): Promise<void> {
	const l = Math.round(clamp(left, 0, 100));
	const r = Math.round(clamp(right, 0, 100));
	await run("amixer", ["-D", device, "sset", control, `${l}%,${r}%`]);
}

async function applyNow(settings: EqSettings): Promise<{ applied: boolean; message: string }> {
	const state = await check(true);
	if (!state.ok) { return { applied: false, message: state.message }; }
	try {
		const balanceControl = optionalControl("EQ_BALANCE_CONTROL");
		const preampControl = optionalControl("EQ_PREAMP_CONTROL");
		const controlDevice = envName("EQ_CONTROL_DEVICE", "default");

		// with a separate control, the bands only carry the curve
		const forBands: EqSettings = { ...settings,
			balance: balanceControl ? 0 : settings.balance,
			preamp: preampControl ? 0 : settings.preamp };
		for (const v of bandValues(forBands, scale())) { await sset(eqDevice(), v.control, v.left, v.right); }

		if (balanceControl) {
			const b = settings.enabled ? settings.balance : 0;
			await sset(controlDevice, balanceControl, b > 0 ? 100 - b : 100, b < 0 ? 100 + b : 100);
		}
		if (preampControl) {
			const [min, max] = optionalRange();
			const db = settings.enabled ? clamp(settings.preamp, min, max) : max;
			const percent = settings.enabled ? ((db - min) / (max - min)) * 100 : 100;
			await sset(controlDevice, preampControl, percent, percent);
		}
		return { applied: true, message: "" };
	} catch (error) {
		availability = null;
		return { applied: false, message: explain(error) };
	}
}

export function apply(settings: EqSettings): Promise<{ applied: boolean; message: string }> {
	const next = queue.then(() => applyNow(settings));
	queue = next.catch(() => {});
	return next;
}

// Never throws: whatever goes wrong shows up as "not available" with the reason
export async function view(applied: boolean, message: string, settings: EqSettings = loadEq()): Promise<EqView> {
	let state: { ok: boolean; message: string };
	try {
		state = await check();
	} catch (error) {
		state = { ok: false, message: String(error) };
	}
	const sc = scale();
	return {
		available: state.ok,
		message: message || state.message,
		applied,
		device: deviceForMessage(),
		settings,
		presets: PRESETS,
		neutralPercent: dbToPercent(0, sc),
		pluginMinDb: pluginRangeDb(sc)[0],
		pluginMaxDb: pluginRangeDb(sc)[1],
		balanceMaxDb: BALANCE_MAX_DB,
		clipRiskDb: CLIP_RISK_DB,
	};
}

// Applies first, then saves: a settings file that cannot be written does not stop the curve from being applied.
// A save failure is reported in the message (the curve then lasts until the next start).
async function applyAndSave(settings: EqSettings): Promise<EqView> {
	const result = await apply(settings);
	let message = result.message;
	try {
		saveEq(settings);
	} catch (error) {
		const e = error as NodeJS.ErrnoException;
		console.log("equaliser: could not save eq.json:", String(error));
		message = `${message ? message + " " : ""}The settings could not be saved (${e.code ?? String(error).slice(0, 80)}): they are lost when cyp restarts. Check that the folder of eq.json is writable (EQ_SETTINGS).`;
	}
	return view(result.applied, message, settings);
}

// At server start: apply the saved settings (a flat curve is not worth a call when the equaliser was never used)
export async function restore(log: (message: string) => void = console.log): Promise<void> {
	const settings = loadEq();
	if (!settings.enabled) { return; }
	const result = await apply(settings);
	log(result.applied ? "equaliser: saved settings applied" : `equaliser: not applied: ${result.message}`);
}

function readBody(request: http.IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		let body = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => {
			body += chunk;
			if (body.length > 4096) { reject(new Error("request too large")); request.destroy(); }
		});
		request.on("end", () => resolve(body));
		request.on("error", reject);
	});
}

function sendJson(response: http.ServerResponse, status: number, data: unknown): void {
	response.writeHead(status, { "Content-Type": "application/json" });
	response.end(JSON.stringify(data));
}

// POSTs must be JSON: a page of another site cannot send that without a CORS preflight, which cyp never allows
function isJsonRequest(request: http.IncomingMessage): boolean {
	return String(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/json");
}

// Answers GET /eq, POST /eq (settings, also saved) and POST /eq/reset. Returns true if the request was for one of them
export function handle(request: http.IncomingMessage, response: http.ServerResponse, url: URL): boolean {
	const pathname = url.pathname;
	if (pathname != "/eq" && pathname != "/eq/reset") { return false; }

	if (request.method == "GET" && pathname == "/eq") {
		view(false, "").then(v => sendJson(response, 200, { ok: true, view: v } satisfies EqResult))
			.catch(error => sendJson(response, 503, { ok: false, error: `equaliser not available: ${String(error)}` } satisfies EqResult));
		return true;
	}
	if (request.method == "POST" && pathname == "/eq/reset") {
		request.resume().on("end", () => {
			applyAndSave(flatSettings())
				.then(v => sendJson(response, 200, { ok: true, view: v } satisfies EqResult))
				.catch(error => sendJson(response, 500, { ok: false, error: `reset failed: ${String(error)}` } satisfies EqResult));
		});
		return true;
	}
	if (request.method == "POST" && pathname == "/eq") {
		if (!isJsonRequest(request)) {
			request.resume();
			sendJson(response, 415, { ok: false, error: "Content-Type must be application/json" } satisfies EqResult);
			return true;
		}
		readBody(request).then(async body => {
			let settings: EqSettings;
			try {
				settings = validateEq(JSON.parse(body || "{}"), loadEq());
			} catch (error) {
				return sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) } satisfies EqResult);
			}
			sendJson(response, 200, { ok: true, view: await applyAndSave(settings) } satisfies EqResult);
		}).catch(error => sendJson(response, /too large/.test(String(error)) ? 413 : 500, { ok: false, error: String(error) } satisfies EqResult));
		return true;
	}
	sendJson(response, 405, { ok: false, error: "method not allowed" } satisfies EqResult);
	return true;
}
