// Fast transfer engine of the app sync (lane 8 of the fast sync design). Pure parts (Controller, RangeMap, SpeedEwma)
// and the I/O parts (Http, TransferEngine) are in one file; compiled to transfer.js by the Makefile (esbuild).
//
// The engine copies a list of files from the device app (or the HA add-on: same protocol) into a folder:
//   - one bandwidth probe first (GET /api/probe?mb=N, only for big plans), then 1..8 workers, adjusted every window
//     (3 s) by the Controller against the measured ceiling; one more stream is tried every 60 s; errors and 503 halve it
//   - small files: parallel files over keep-alive connections, one stream each
//   - big files (>= 32 MiB) with Accept-Ranges and a strong ETag: parallel Range segments written positionally into one
//     preallocated .part file; the done ranges are persisted in <name>.part.ranges.json, so a later run resumes
//   - every old-server behaviour is the fallback: no ranges / no probe / no keep-alive / no X-Max-Streams = one whole
//     GET per file, as before (fewer streams)
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as path from "path";
import type { FileHandle } from "fs/promises";
import { writeFileAtomic } from "./fs-safe.js";

export const MiB = 1024 * 1024;

export const MAX_STREAMS = 8; // hard upper bound of parallel streams
const LEGACY_MAX_STREAMS = 4; // no X-Max-Streams header seen: an old server (the box's ContentServer has 4 threads)
const WINDOW_MS = 3000;
const RE_PROBE_WINDOWS = 20; // one more stream is tried every 60 s
const BEST_DECAY_PER_WINDOW = Math.pow(0.98, WINDOW_MS / 60000); // 0.98 per minute
const RANGE_THRESHOLD = 32 * MiB;
const SEGMENT_MIN = 8 * MiB;
const SEGMENT_MAX = 64 * MiB;
const STEAL_MIN = 4 * MiB;
const BUFFER_BYTES = 1 * MiB; // writes happen in blocks of this size (socket reads are filled into it)
const PERSIST_BYTES = 32 * MiB;
const PERSIST_MS = 5000;
const MAX_RETRIES = 3; // per segment or file, after the first try: waits 0.5, 1, 2 s
const MAX_BUSY_WAIT_FACTOR = 120; // give up on 503 answers after this many retry bases of waiting (60 s)
const PART_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const PROBE_MIN_BYTES = 200 * MiB; // the probe runs for plans bigger than this ...
const PROBE_MIN_FILES = 50; // ... or with more files than this
export const RANGES_SUFFIX = ".ranges.json";

export class SyncError extends Error {
	retryable: boolean;
	stopped = false;
	restart = false; // a ranged transfer cannot go on (server ignores ranges / the file changed): start again as one stream
	status = 0;
	retryAfterMs = 0;

	constructor(message: string, retryable: boolean) {
		super(message);
		this.retryable = retryable;
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function stoppedError(): SyncError {
	const error = new SyncError("stopped", false);
	error.stopped = true;
	return error;
}

function restartError(message: string): SyncError {
	const error = new SyncError(message, false);
	error.restart = true;
	return error;
}

// Another unit of the same ranged file gave up: the rest of the units of that file just end
class TaskDead extends Error {}

function toSyncError(error: unknown): SyncError {
	if (error instanceof SyncError) { return error; }
	const code = (error as NodeJS.ErrnoException | null)?.code;
	if (code == "ECONNRESET" || code == "ERR_STREAM_PREMATURE_CLOSE" || code == "EPIPE" || code == "ETIMEDOUT" || code == "ECONNREFUSED") {
		return new SyncError(`connection lost: ${errorMessage(error)}`, true);
	}
	if (code === undefined && /aborted|premature close|socket hang up/i.test(errorMessage(error))) {
		return new SyncError(`connection lost: ${errorMessage(error)}`, true);
	}
	return new SyncError(`write failed: ${errorMessage(error)}`, false);
}

// ---------------------------------------------------------------------------------------------------------------
// Controller: the number of parallel streams (design 3.4). Pure: feed it one window at a time.

export interface WindowSample {
	goodput: number; // bytes per second handed to the writer in the window
	errors: number; // failed attempts in the window
	throttled: boolean; // the server answered 503 in the window
}

export class Controller {
	k: number;
	kMax: number;
	best: number; // best window goodput seen (decays 2 % per minute), starts at the probe ceiling
	private ceiling: number | null;
	private last: "none" | "up" | "down" = "none";
	private hold = 0;
	private prev = 0;
	private sinceUp = RE_PROBE_WINDOWS - 1; // the first full window may already try one more stream
	private low = 0;

	constructor(k0: number, kMax: number, ceiling: number | null = null) {
		this.kMax = Math.max(1, Math.min(MAX_STREAMS, Math.floor(kMax)));
		this.k = Math.max(1, Math.min(this.kMax, Math.floor(k0)));
		this.ceiling = ceiling;
		this.best = ceiling ?? 0;
	}

	setMax(kMax: number): void {
		this.kMax = Math.max(1, Math.min(MAX_STREAMS, Math.floor(kMax)));
		if (this.k > this.kMax) { this.k = this.kMax; }
	}

	// Returns the new k
	onWindow(w: WindowSample): number {
		const g = w.goodput;
		this.best = Math.max(this.best * BEST_DECAY_PER_WINDOW, g);
		const prev = this.prev;
		this.prev = g;
		this.sinceUp++;

		if (w.errors > 0 || w.throttled) {
			this.k = Math.max(1, Math.floor(this.k / 2));
			this.hold = 2;
			this.last = "none";
			this.low = 0;
			return this.k;
		}
		if (this.hold > 0) { this.hold--; this.last = "none"; return this.k; }
		if (g <= 0) { return this.k; } // nothing moved (e.g. only a finishing step): no information

		if (this.last == "up") {
			this.last = "none";
			if (g >= prev * 1.05) {
				// the stream paid off: keep it, and try one more while the ceiling is not reached
				if (this.k < this.kMax && (this.ceiling === null || g < 0.95 * this.ceiling)) { this.up(); }
			} else {
				this.k = Math.max(1, this.k - 1);
				this.hold = 5;
			}
			return this.k;
		}
		if (this.last == "down") {
			this.last = "none";
			if (g < prev * 0.97) { this.k = Math.min(this.kMax, this.k + 1); } // it was worse: undo
			return this.k;
		}
		if (this.sinceUp >= RE_PROBE_WINDOWS && this.k < this.kMax) { this.up(); return this.k; }
		if (g < 0.6 * this.best && this.k > 1) {
			this.low++;
			if (this.low >= 3) { this.k--; this.last = "down"; this.low = 0; }
		} else {
			this.low = 0;
		}
		return this.k;
	}

	private up(): void {
		this.k++;
		this.last = "up";
		this.sinceUp = 0;
	}
}

// ---------------------------------------------------------------------------------------------------------------
// RangeMap: the done byte ranges of a file ([start, end) pairs, sorted, disjoint, merged when they touch)

export class RangeMap {
	private iv: Array<[number, number]> = [];

	// null when the data is not a valid range list for a file of this size
	static fromJSON(data: unknown, size: number): RangeMap | null {
		if (!Array.isArray(data)) { return null; }
		const map = new RangeMap();
		for (const item of data) {
			if (!Array.isArray(item) || item.length != 2) { return null; }
			const a: unknown = item[0];
			const b: unknown = item[1];
			if (typeof a != "number" || typeof b != "number" || !Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b <= a || b > size) { return null; }
			map.add(a, b);
		}
		return map;
	}

	add(start: number, end: number): void {
		if (end <= start) { return; }
		let s = start;
		let e = end;
		const out: Array<[number, number]> = [];
		let placed = false;
		for (const [a, b] of this.iv) {
			if (b < s) { out.push([a, b]); }
			else if (a > e) {
				if (!placed) { out.push([s, e]); placed = true; }
				out.push([a, b]);
			} else { s = Math.min(s, a); e = Math.max(e, b); }
		}
		if (!placed) { out.push([s, e]); }
		this.iv = out;
	}

	covered(): number {
		let sum = 0;
		for (const [a, b] of this.iv) { sum += b - a; }
		return sum;
	}

	isComplete(size: number): boolean {
		return size > 0 ? this.iv.length == 1 && this.iv[0]?.[0] === 0 && this.iv[0]?.[1] === size : false;
	}

	// The gaps in [0, size)
	missing(size: number): Array<[number, number]> {
		const gaps: Array<[number, number]> = [];
		let pos = 0;
		for (const [a, b] of this.iv) {
			if (a > pos) { gaps.push([pos, a]); }
			pos = Math.max(pos, b);
		}
		if (pos < size) { gaps.push([pos, size]); }
		return gaps;
	}

	toJSON(): Array<[number, number]> {
		return this.iv.map(([a, b]): [number, number] => [a, b]);
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Progress model: speed as an exponentially weighted average over a 15 s time constant, and the time left

export class SpeedEwma {
	private t0 = 0;
	private b0 = 0;
	private lastT = 0;
	private lastBytes = 0;
	private value: number | null = null;
	private started = false;

	constructor(private readonly tauMs = 15000, private readonly minSpanMs = 1500) {}

	reset(nowMs: number, bytes: number): void {
		this.t0 = nowMs;
		this.b0 = bytes;
		this.lastT = nowMs;
		this.lastBytes = bytes;
		this.value = null;
		this.started = true;
	}

	// Feed the byte counter; returns the speed (bytes per second) or null while there is not enough data
	update(nowMs: number, bytes: number): number | null {
		if (!this.started) { this.reset(nowMs, bytes); return null; }
		const dt = nowMs - this.lastT;
		if (dt <= 0) { return this.value; }
		if (bytes < this.lastBytes) { // the counter was rolled back (a failed file): only move the base
			this.lastBytes = bytes;
			this.lastT = nowMs;
			return this.value;
		}
		const inst = (bytes - this.lastBytes) / (dt / 1000);
		if (this.value === null) {
			if (nowMs - this.t0 >= this.minSpanMs) { this.value = (bytes - this.b0) / ((nowMs - this.t0) / 1000); }
		} else {
			const alpha = 1 - Math.exp(-dt / this.tauMs);
			this.value += alpha * (inst - this.value);
		}
		this.lastBytes = bytes;
		this.lastT = nowMs;
		return this.value;
	}

	get speed(): number | null { return this.value; }
}

// Seconds left, or null when unknown
export function etaOf(bytesLeft: number, speed: number | null, totalKnown: boolean): number | null {
	if (!totalKnown || speed === null || speed < 1) { return null; }
	return bytesLeft <= 0 ? 0 : bytesLeft / speed;
}

// ---------------------------------------------------------------------------------------------------------------
// HTTP: keep-alive agents, status handling

export interface Resp {
	status: number;
	headers: http.IncomingHttpHeaders;
	res: http.IncomingMessage;
}

function headerOf(headers: http.IncomingHttpHeaders, name: string): string {
	const value = headers[name];
	return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

export function parseContentRange(value: string): { start: number; end: number; total: number } | null {
	const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value.trim());
	if (!m) { return null; }
	return { start: Number(m[1]), end: Number(m[2]), total: Number(m[3]) };
}

function isStrongEtag(etag: string): boolean {
	return etag.length >= 3 && !etag.startsWith("W/") && etag.startsWith("\"") && etag.endsWith("\"");
}

export class Http {
	readonly httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15000 });
	readonly httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15000 });
	onHeaders: (headers: http.IncomingHttpHeaders) => void = () => {};
	serverMax: number | null = null; // X-Max-Streams of the last answer that had it (also from the file list)
	private readonly key: string;
	private readonly timeoutMs: number;

	constructor(key: string, timeoutMs = 30000) {
		this.key = key;
		this.timeoutMs = timeoutMs;
	}

	close(): void {
		this.httpAgent.destroy();
		this.httpsAgent.destroy();
	}

	// Resolves for any status; connection problems are SyncErrors
	get(url: string, headers: Record<string, string> = {}): Promise<Resp> {
		return new Promise((resolve, reject) => {
			const attempt = (retriesLeft: number): void => {
				const secure = url.startsWith("https:");
				const lib = secure ? https : http;
				let response = null as http.IncomingMessage | null;
				const req = lib.get(url, {
					headers: { Authorization: `Bearer ${this.key}`, ...headers },
					agent: secure ? this.httpsAgent : this.httpAgent,
					timeout: this.timeoutMs,
				}, res => {
					response = res;
					res.on("error", () => {}); // the reader of the body sees it; this only keeps a late error from being fatal
					const max = Number(headerOf(res.headers, "x-max-streams"));
					if (Number.isInteger(max) && max >= 1) { this.serverMax = Math.min(max, MAX_STREAMS); }
					this.onHeaders(res.headers);
					resolve({ status: res.statusCode ?? 0, headers: res.headers, res });
				});
				req.on("timeout", () => {
					const error = new SyncError("the phone app did not answer in time", true);
					if (response) { response.destroy(error); }
					req.destroy(error);
				});
				req.on("error", (error: NodeJS.ErrnoException) => {
					// a kept-alive socket the server had already closed: the request never reached it, send it again
					if (!response && retriesLeft > 0 && req.reusedSocket && (error.code == "ECONNRESET" || error.code == "EPIPE")) {
						attempt(retriesLeft - 1);
						return;
					}
					reject(error instanceof SyncError ? error : new SyncError(`cannot reach the phone app: ${error.message}`, true));
				});
			};
			attempt(2);
		});
	}

	// A GET that must answer one of `accepted`; other statuses become SyncErrors (503 carries Retry-After)
	async getChecked(url: string, headers: Record<string, string>, accepted: readonly number[]): Promise<Resp> {
		const resp = await this.get(url, headers);
		if (accepted.includes(resp.status)) { return resp; }
		resp.res.resume();
		let error: SyncError;
		if (resp.status === 401) {
			error = new SyncError("the phone app rejected the key", false);
		} else {
			error = new SyncError(`the phone app answered ${resp.status}`, resp.status >= 500);
		}
		error.status = resp.status;
		const retryAfter = Number(headerOf(resp.headers, "retry-after"));
		error.retryAfterMs = Number.isFinite(retryAfter) && retryAfter >= 0 ? Math.min(30, retryAfter) * 1000 : 2000;
		throw error;
	}

	async getText(url: string): Promise<string> {
		const resp = await this.getChecked(url, {}, [200]);
		return new Promise((resolve, reject) => {
			let body = "";
			resp.res.setEncoding("utf8");
			resp.res.on("data", (chunk: string) => { body += chunk; });
			resp.res.on("end", () => resolve(body));
			resp.res.on("error", error => reject(toSyncError(error)));
			resp.res.on("aborted", () => reject(new SyncError("connection lost while reading the answer", true)));
		});
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Part files from interrupted runs. A .part with a valid ranges file next to it is kept (the engine resumes it);
// everything else, and anything older than a week, goes.

export function cleanStaleParts(dir: string, nowMs = Date.now(), maxAgeMs = PART_MAX_AGE_MS): void {
	const walk = (current: string): void => {
		const entries = fs.readdirSync(current, { withFileTypes: true });
		const names = new Set(entries.map(e => e.name));
		for (const entry of entries) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) { walk(full); continue; }
			if (entry.name.endsWith(".part")) {
				const metaName = entry.name + RANGES_SUFFIX;
				let keep = false;
				if (names.has(metaName) && entry.isFile()) {
					try {
						const age = nowMs - fs.statSync(full).mtimeMs;
						const meta: unknown = JSON.parse(fs.readFileSync(path.join(current, metaName), "utf8"));
						keep = age <= maxAgeMs && typeof meta == "object" && meta !== null && "done" in meta;
					} catch (e) { keep = false; }
				}
				if (!keep) {
					fs.unlinkSync(full);
					if (names.has(metaName)) { try { fs.unlinkSync(path.join(current, metaName)); } catch (e) { /* gone */ } }
				}
			} else if (entry.name.endsWith(".part" + RANGES_SUFFIX) && !names.has(entry.name.slice(0, -RANGES_SUFFIX.length))) {
				fs.unlinkSync(full); // ranges without a part file
			}
		}
	};
	walk(dir);
}

// ---------------------------------------------------------------------------------------------------------------
// Disk probe: how fast the target folder takes writes (1 MiB writes, fsync at the end). Cached per folder for 24 h.

const diskCache = new Map<string, { at: number; rate: number }>();

export async function diskProbe(dir: string, bytes = 32 * MiB, nowMs = Date.now()): Promise<number | null> {
	const cached = diskCache.get(dir);
	if (cached && nowMs - cached.at < 24 * 3600 * 1000) { return cached.rate; }
	const file = path.join(dir, `.cyp-speedtest-${process.pid}-${nowMs}`);
	let fh: FileHandle | null = null;
	try {
		fh = await fs.promises.open(file, "wx", 0o600);
		const block = crypto.randomBytes(MiB);
		const started = process.hrtime.bigint();
		for (let written = 0; written < bytes; written += MiB) { await fh.write(block, 0, MiB, written); }
		await fh.sync();
		const seconds = Number(process.hrtime.bigint() - started) / 1e9;
		const rate = bytes / Math.max(seconds, 0.001);
		diskCache.set(dir, { at: nowMs, rate });
		return rate;
	} catch (e) {
		return null;
	} finally {
		if (fh) { try { await fh.close(); } catch (e) { /* ignore */ } }
		try { fs.unlinkSync(file); } catch (e) { /* not created */ }
	}
}

// ---------------------------------------------------------------------------------------------------------------
// The engine

export interface TransferFile {
	name: string; // only for messages
	size: number; // listed size, <= 0 = unknown
	sha256: string | null; // listed SHA-256 (hex) or null
	url: string;
	part: string; // path of the .part file
}

export interface EngineHooks {
	onBytes(n: number): void; // bytes written (negative: a failed attempt is rolled back)
	onStreams(k: number, max: number): void;
	onCeiling(bytesPerSecond: number, limit: string): void;
	onPhase(phase: "probing" | "copying"): void;
	onActive(names: string[]): void;
	beforeFile(file: TransferFile): void; // may throw: that file fails
	onFileDone(file: TransferFile): "added" | "conflict"; // moves the finished .part into place
	onFileFailed(file: TransferFile, error: SyncError): void;
}

export interface EngineOptions {
	maxStreams: number; // 0 = auto (up to 8), N = never more than N
	isStopped: () => boolean;
	log: (message: string) => void;
	probe?: boolean; // default: when the plan is big (see PROBE_MIN_*)
	probeDir?: string; // folder for the disk probe
	probeMs?: number;
	windowMs?: number;
	retryBaseMs?: number;
	rangeThreshold?: number;
	segmentMin?: number;
	segmentMax?: number;
	stealMin?: number;
	bufferBytes?: number;
	persistBytes?: number;
	persistMs?: number;
	initialStreams?: number;
}

export interface RunOutcome {
	stopped: boolean;
	error: SyncError | null; // a retryable failure that ended the run (the rest was stopped, partial files kept)
	bytes: number;
	seconds: number;
}

interface Seg {
	start: number;
	end: number; // exclusive; shrinks when another worker steals the tail
	pos: number; // next byte to write (everything before it, from start, is on disk)
	received: number; // next byte to take from the socket
	claimed: boolean;
}

interface Task {
	file: TransferFile;
	status: "todo" | "running" | "done" | "failed";
	mode: "whole" | "pilot" | "ranged";
	wholeClaimed: boolean;
	pilotClaimed: boolean;
	ranges: RangeMap;
	etag: string;
	fh: FileHandle | null;
	segs: Seg[];
	active: number;
	dead: boolean;
	fallback: boolean;
	fellBack: boolean;
	deadReason: SyncError | null;
	started: boolean;
	counted: number; // bytes counted for a whole-file attempt (rolled back on failure)
	sinceMeta: number;
	lastMeta: number;
	persisting: Promise<void> | null;
	opening: Promise<void> | null;
	finishing: boolean;
	resume: { ranges: RangeMap; etag: string } | null;
}

type Unit =
	| { kind: "whole"; task: Task }
	| { kind: "pilot"; task: Task }
	| { kind: "seg"; task: Task; seg: Seg };

export class TransferEngine {
	private readonly http: Http;
	private readonly hooks: EngineHooks;
	private readonly opts: EngineOptions;
	private readonly listUrl: string;
	private readonly rangeThreshold: number;
	private readonly segmentMin: number;
	private readonly segmentMax: number;
	private readonly stealMin: number;
	private readonly bufferBytes: number;
	private readonly persistBytes: number;
	private readonly persistMs: number;
	private readonly windowMs: number;
	private readonly retryBaseMs: number;
	private tasks: Task[] = [];
	private k = 1;
	private ctrl: Controller | null = null;
	private serverRanges: boolean | null = null;
	private activeUnits = 0;
	private finishers = 0;
	private aborted = false;
	private fatal: SyncError | null = null;
	private winBytes = 0;
	private winErrors = 0;
	private winThrottled = false;
	private totalBytes = 0;
	private ceiling = 0;
	private limit = "";
	private bufPool: Buffer[] = [];
	private finish: (() => void) | null = null;
	private finished = false;
	private stoppedSeen = false;
	private lastTick = 0;

	// The caller owns the Http object (and closes it): it is also used for the file list
	constructor(baseUrl: string, http: Http, hooks: EngineHooks, opts: EngineOptions) {
		this.listUrl = baseUrl;
		this.hooks = hooks;
		this.opts = opts;
		this.http = http;
		this.http.onHeaders = () => this.observe();
		this.rangeThreshold = opts.rangeThreshold ?? RANGE_THRESHOLD;
		this.segmentMin = opts.segmentMin ?? SEGMENT_MIN;
		this.segmentMax = opts.segmentMax ?? SEGMENT_MAX;
		this.stealMin = opts.stealMin ?? STEAL_MIN;
		this.bufferBytes = opts.bufferBytes ?? BUFFER_BYTES;
		this.persistBytes = opts.persistBytes ?? PERSIST_BYTES;
		this.persistMs = opts.persistMs ?? PERSIST_MS;
		this.windowMs = opts.windowMs ?? WINDOW_MS;
		this.retryBaseMs = opts.retryBaseMs ?? 500;
	}

	// What the server said about its stream budget (X-Max-Streams), seen on any answer
	private observe(): void {
		this.ctrl?.setMax(this.kMaxNow());
	}

	kMaxNow(): number {
		const user = this.opts.maxStreams > 0 ? Math.min(MAX_STREAMS, Math.floor(this.opts.maxStreams)) : MAX_STREAMS;
		return Math.max(1, Math.min(user, this.http.serverMax ?? LEGACY_MAX_STREAMS));
	}

	get streams(): number { return this.k; }

	private quitting(): boolean {
		if (this.opts.isStopped()) { this.stoppedSeen = true; }
		return this.aborted || this.stoppedSeen;
	}

	private quitCheck(): void { if (this.quitting()) { throw stoppedError(); } }

	private async sleep(ms: number): Promise<void> {
		let left = ms;
		while (left > 0 && !this.quitting()) {
			const step = Math.min(left, 100);
			await new Promise(resolve => setTimeout(resolve, step));
			left -= step;
		}
		this.quitCheck();
	}

	private acquire(): Buffer { return this.bufPool.pop() ?? Buffer.allocUnsafe(this.bufferBytes); }
	private release(buf: Buffer): void { if (this.bufPool.length < MAX_STREAMS * 2) { this.bufPool.push(buf); } }

	private account(n: number): void {
		this.winBytes += n;
		this.totalBytes += n;
		this.hooks.onBytes(n);
	}

	// A GET that waits out 503 answers (they count against the controller, not against the retries)
	private async open(url: string, headers: Record<string, string>, accepted: readonly number[]): Promise<Resp> {
		let waited = 0;
		for (;;) {
			this.quitCheck();
			try {
				return await this.http.getChecked(url, headers, accepted);
			} catch (error) {
				if (!(error instanceof SyncError) || error.status !== 503) { throw error; }
				this.winThrottled = true;
				const wait = Math.max(this.retryBaseMs, Math.min(error.retryAfterMs, this.retryBaseMs * 20));
				waited += wait;
				if (waited > this.retryBaseMs * MAX_BUSY_WAIT_FACTOR) { throw error; }
				await this.sleep(wait);
			}
		}
	}

	// -- probe ----------------------------------------------------------------------------------------------------

	private async probeStream(mb: number, ms: number): Promise<{ bytes: number; first: number; last: number }> {
		const resp = await this.http.getChecked(`${this.listUrl}/api/probe?mb=${mb}`, {}, [200]);
		let bytes = 0;
		let first = 0;
		let last = 0;
		const deadline = Date.now() + ms;
		try {
			for await (const chunk of resp.res) {
				const now = Date.now();
				if (!first) { first = now; }
				bytes += (chunk as Buffer).length;
				last = now;
				if (now >= deadline || this.quitting()) { resp.res.destroy(); break; }
			}
		} catch (e) {
			if (bytes === 0) { throw toSyncError(e); }
		}
		return { bytes, first, last };
	}

	// Aggregate rate of n parallel probe streams, from the first byte to the last byte over all of them
	private async probeParallel(n: number, mb: number, ms: number): Promise<number> {
		const results = await Promise.all(Array.from({ length: n }, () => this.probeStream(mb, ms)));
		let bytes = 0;
		let first = Infinity;
		let last = 0;
		for (const r of results) {
			bytes += r.bytes;
			if (r.first) { first = Math.min(first, r.first); }
			last = Math.max(last, r.last);
		}
		if (!isFinite(first) || bytes === 0) { return 0; }
		return bytes / (Math.max(last - first, 1) / 1000);
	}

	// null: the server has no probe (old app): the controller starts without a ceiling
	async measure(): Promise<{ rates: Array<[number, number]>; cNet: number; k0: number } | null> {
		const ms = this.opts.probeMs ?? 2000;
		try {
			await this.probeStream(1, ms); // warm-up: opens the TCP window, not counted
			const rates: Array<[number, number]> = [];
			const r1 = await this.probeParallel(1, 32, ms);
			rates.push([1, r1]);
			let prev = r1;
			for (const n of [2, 4, 8]) {
				if (n > this.kMaxNow() || this.quitting()) { break; }
				const r = await this.probeParallel(n, 64, ms);
				rates.push([n, r]);
				if (r < prev * 1.05) { break; } // more streams do not help: no need to try even more
				prev = r;
			}
			const cNet = Math.max(...rates.map(([, r]) => r));
			if (cNet <= 0) { return null; }
			const k0 = rates.find(([, r]) => r >= 0.95 * cNet)?.[0] ?? 1;
			return { rates, cNet, k0 };
		} catch (error) {
			if (error instanceof SyncError && error.status === 401) { throw error; }
			this.opts.log(`probe: not available (${errorMessage(error)})`);
			return null;
		}
	}

	// -- planning -------------------------------------------------------------------------------------------------

	private newTask(file: TransferFile): Task {
		return {
			file, status: "todo", mode: "whole", wholeClaimed: false, pilotClaimed: false, ranges: new RangeMap(), etag: "",
			fh: null, segs: [], active: 0, dead: false, fallback: false, fellBack: false, deadReason: null, started: false,
			counted: 0, sinceMeta: 0, lastMeta: Date.now(), persisting: null, opening: null, finishing: false, resume: null,
		};
	}

	private metaPath(task: Task): string { return task.file.part + RANGES_SUFFIX; }

	private discard(task: Task): void {
		for (const f of [task.file.part, this.metaPath(task)]) { try { fs.unlinkSync(f); } catch (e) { /* not there */ } }
	}

	// A .part with a valid range map of the same file can be continued. Returns the bytes already there.
	private loadResume(task: Task): number {
		const file = task.file;
		try {
			const lst = fs.lstatSync(file.part);
			const meta: unknown = JSON.parse(fs.readFileSync(this.metaPath(task), "utf8"));
			if (!lst.isFile() || lst.size !== file.size || typeof meta != "object" || meta === null) { throw new Error("no match"); }
			const m = meta as Record<string, unknown>;
			const ranges = RangeMap.fromJSON(m["done"], file.size);
			const etag = m["etag"];
			if (m["version"] !== 1 || m["size"] !== file.size || typeof etag != "string" || !isStrongEtag(etag) || !ranges) { throw new Error("no match"); }
			if (file.sha256 && m["sha256"] && m["sha256"] !== file.sha256) { throw new Error("changed"); }
			task.resume = { ranges, etag };
			return ranges.covered();
		} catch (e) {
			this.discard(task);
			return 0;
		}
	}

	private segmentSize(size: number, k: number): number {
		const align = Math.min(MiB, this.segmentMin);
		const raw = Math.min(this.segmentMax, Math.max(this.segmentMin, size / (4 * Math.max(1, k))));
		return Math.max(align, Math.round(raw / align) * align);
	}

	private planSegments(task: Task): void {
		const size = task.file.size;
		const s = this.segmentSize(size, Math.max(2, this.k));
		for (const [a, b] of task.ranges.missing(size)) {
			for (let start = a; start < b; start += s) {
				const end = Math.min(b, start + s);
				task.segs.push({ start, end, pos: start, received: start, claimed: false });
			}
		}
	}

	// -- run ------------------------------------------------------------------------------------------------------

	async run(files: TransferFile[], alreadyDone?: (bytes: number) => void): Promise<RunOutcome> {
		const started = Date.now();
		this.tasks = files.map(f => this.newTask(f));
		let planBytes = 0;
		let resumed = 0;
		for (const t of this.tasks) {
			planBytes += Math.max(0, t.file.size);
			if (t.file.size >= this.rangeThreshold) {
				const got = this.loadResume(t);
				if (t.resume) {
					t.mode = "ranged";
					t.ranges = t.resume.ranges;
					t.etag = t.resume.etag;
					resumed += got;
				} else {
					t.mode = "pilot";
				}
			}
		}
		if (resumed > 0) {
			this.hooks.onBytes(resumed); // before the first poll: the speed does not see it as a jump
			alreadyDone?.(resumed);
			this.opts.log(`transfer: resuming ${Math.round(resumed / MiB)} MiB from earlier .part files`);
		}

		// probe first, for big plans
		const wantProbe = this.opts.probe ?? (planBytes - resumed > PROBE_MIN_BYTES || files.length > PROBE_MIN_FILES);
		let ceiling: number | null = null;
		let k0 = this.opts.initialStreams ?? 0;
		if (wantProbe && !this.quitting()) {
			this.hooks.onPhase("probing");
			const m = await this.measure();
			if (m) {
				ceiling = m.cNet;
				this.limit = "network";
				const disk = this.opts.probeDir ? await diskProbe(this.opts.probeDir) : null;
				if (disk !== null && disk < ceiling) { ceiling = disk; this.limit = "disk"; }
				this.opts.log(`probe: ${m.rates.map(([n, r]) => `${n}x ${(r / MiB).toFixed(1)}`).join(", ")} MiB/s, disk ${disk === null ? "?" : (disk / MiB).toFixed(1)} MiB/s, ceiling ${(ceiling / MiB).toFixed(1)} MiB/s (${this.limit})`);
				if (!this.opts.initialStreams) {
					k0 = m.k0;
					if (disk !== null && disk < m.cNet) { k0 = Math.min(k0, 2); } // disk bound: streams cannot help
				}
			}
		}
		const kMax = this.kMaxNow();
		if (!k0) { k0 = this.http.serverMax === null ? 2 : Math.min(4, kMax); }
		this.ctrl = new Controller(k0, kMax, ceiling);
		this.k = this.ctrl.k;
		if (ceiling !== null) { this.ceiling = ceiling; this.hooks.onCeiling(ceiling, this.limit); }
		this.hooks.onStreams(this.k, this.ctrl.kMax);
		this.hooks.onPhase("copying");

		this.lastTick = Date.now();
		const timer = setInterval(() => this.tick(), this.windowMs);
		try {
			await new Promise<void>(resolve => {
				this.finish = resolve;
				for (const t of this.tasks) {
					// a resumed file that is complete only needs its final steps
					if (t.mode == "ranged" && t.ranges.isComplete(t.file.size)) { this.startFinisher(t, true); }
					else if (t.mode == "ranged") { this.planSegments(t); }
				}
				this.pump();
			});
		} finally {
			clearInterval(timer);
			await this.closeAll();
		}
		const seconds = (Date.now() - started) / 1000;
		if (this.totalBytes > 0 && !this.fatal) {
			const rate = this.totalBytes / Math.max(seconds, 0.001);
			const eff = this.ceiling > 0 ? `, ${Math.round(100 * rate / this.ceiling)} % of the measured ceiling` : "";
			this.opts.log(`transfer: ${(this.totalBytes / MiB).toFixed(1)} MiB in ${seconds.toFixed(1)} s = ${(rate / MiB).toFixed(1)} MiB/s with up to ${this.k} streams${eff}`);
		}
		return { stopped: (this.stoppedSeen || this.opts.isStopped()) && !this.fatal, error: this.fatal, bytes: this.totalBytes, seconds };
	}

	// One controller window: the goodput of the window decides the number of streams
	private tick(): void {
		const ctrl = this.ctrl;
		if (!ctrl || this.finished) { return; }
		const now = Date.now();
		const elapsedMs = now - this.lastTick;
		this.lastTick = now;
		const bytes = this.winBytes;
		const errors = this.winErrors;
		const throttled = this.winThrottled;
		this.winBytes = 0;
		this.winErrors = 0;
		this.winThrottled = false;
		if (this.activeUnits === 0 && bytes === 0) { return; }
		const g = bytes / (Math.max(elapsedMs, 1) / 1000);
		ctrl.setMax(this.kMaxNow());
		const before = this.k;
		this.k = ctrl.onWindow({ goodput: g, errors, throttled });
		if (g > this.ceiling) { this.ceiling = g; this.hooks.onCeiling(g, this.limit); }
		if (this.k !== before) {
			this.opts.log(`transfer: ${(g / MiB).toFixed(1)} MiB/s, streams ${before} -> ${this.k}${throttled ? " (server busy)" : errors ? " (errors)" : ""}`);
		}
		this.hooks.onStreams(this.k, ctrl.kMax);
		if (this.k > before) { this.pump(); }
	}

	private pump(): void {
		if (this.finished) { return; }
		while (!this.quitting() && this.activeUnits < this.k) {
			const unit = this.claim();
			if (!unit) { break; }
			this.activeUnits++;
			this.reportActive();
			void this.exec(unit);
		}
		this.checkDone();
	}

	private checkDone(): void {
		if (this.finished || this.activeUnits > 0 || this.finishers > 0) { return; }
		if (!this.quitting()) {
			const pending = this.tasks.filter(t => t.status != "done" && t.status != "failed");
			if (pending.length > 0 && this.claimPeek()) { return; } // work that the next pump starts
			for (const t of pending) {
				// nothing can start and nothing runs: do not hang
				t.status = "failed";
				this.hooks.onFileFailed(t.file, new SyncError("the transfer could not continue", false));
			}
		}
		this.finished = true;
		this.finish?.();
	}

	private claimPeek(): boolean {
		for (const t of this.tasks) {
			if (t.status == "done" || t.status == "failed") { continue; }
			if (t.mode == "whole" && !t.wholeClaimed) { return true; }
			if (t.mode == "pilot" && !t.pilotClaimed && !t.dead) { return true; }
			if (t.mode == "ranged" && !t.dead && t.segs.some(s => !s.claimed)) { return true; }
		}
		return false;
	}

	private reportActive(): void {
		const names = this.tasks.filter(t => t.status == "running" && (t.active > 0 || (t.mode == "whole" && t.wholeClaimed))).map(t => t.file.name);
		this.hooks.onActive(names.slice(0, MAX_STREAMS));
	}

	// The next piece of work, in file order: a whole small file, the pilot request of a big file, a segment, or half of
	// the biggest segment still running ("work stealing", so the last file does not end on one slow stream)
	private claim(): Unit | null {
		for (const t of this.tasks) {
			if (t.status == "done" || t.status == "failed") { continue; }
			if (t.mode == "whole") {
				if (t.wholeClaimed) { continue; }
				t.wholeClaimed = true;
				t.status = "running";
				return { kind: "whole", task: t };
			}
			if (t.dead) { continue; }
			if (t.mode == "pilot") {
				if (t.pilotClaimed) { continue; }
				t.pilotClaimed = true;
				t.status = "running";
				t.active++;
				return { kind: "pilot", task: t };
			}
			const free = t.segs.find(s => !s.claimed);
			if (free) { free.claimed = true; t.status = "running"; t.active++; return { kind: "seg", task: t, seg: free }; }
			let victim: Seg | null = null;
			for (const s of t.segs) {
				if (s.claimed && s.end - s.received >= 2 * this.stealMin && (!victim || s.end - s.received > victim.end - victim.received)) { victim = s; }
			}
			if (victim) {
				const align = Math.min(MiB, this.segmentMin);
				const rest = victim.end - victim.received;
				const mid = victim.received + Math.floor(rest / 2 / align) * align;
				if (mid > victim.received && mid < victim.end) {
					const stolen: Seg = { start: mid, end: victim.end, pos: mid, received: mid, claimed: true };
					victim.end = mid;
					t.segs.push(stolen);
					t.active++;
					return { kind: "seg", task: t, seg: stolen };
				}
			}
		}
		return null;
	}

	private async exec(unit: Unit): Promise<void> {
		const t = unit.task;
		try {
			if (!t.started) {
				t.started = true;
				this.hook(() => this.hooks.beforeFile(t.file));
			}
			if (unit.kind == "whole") { await this.runWhole(t); }
			else if (unit.kind == "pilot") { await this.runPilot(t); }
			else { await this.runSegment(t, unit.seg); }
		} catch (error) {
			this.failUnit(unit, error);
		} finally {
			if (unit.kind != "whole") { t.active--; await this.afterRangedUnit(t); }
			this.activeUnits--; // after the follow-up work: the run is not over while it is going on
			this.reportActive();
			this.pump();
		}
	}

	// A hook of the caller failed (symlink check, rename): that file fails with the message of the error
	private hook<T>(fn: () => T): T {
		try { return fn(); } catch (error) { throw error instanceof SyncError ? error : new SyncError(errorMessage(error), false); }
	}

	// A unit failed: decide whether the file fails, the run is aborted, or a ranged file falls back to one stream
	private failUnit(unit: Unit, error: unknown): void {
		const t = unit.task;
		if (error instanceof TaskDead) { return; }
		const err = toSyncError(error);
		if (err.stopped) { return; }
		this.winErrors++;
		if (unit.kind == "whole") {
			t.counted = 0;
			if (err.retryable) { this.abort(err); } else { this.failTask(t, err); }
			return;
		}
		t.dead = true;
		if (err.restart && !t.fellBack) { t.fallback = true; return; }
		if (err.retryable) { this.abort(err); return; }
		t.deadReason = err;
	}

	private abort(error: SyncError): void {
		this.fatal ??= error;
		this.aborted = true;
	}

	private failTask(t: Task, error: SyncError): void {
		t.status = "failed";
		this.hooks.onFileFailed(t.file, error);
	}

	// When the last unit of a ranged file ends: finish it, fall back, fail it, or just persist it (stop / abort)
	private async afterRangedUnit(t: Task): Promise<void> {
		if (t.active > 0 || t.status == "done" || t.status == "failed") { return; }
		if (t.fallback) {
			this.hooks.onBytes(-t.ranges.covered());
			await this.closeFh(t);
			this.discard(t);
			t.ranges = new RangeMap();
			t.segs = [];
			t.etag = "";
			t.mode = "whole";
			t.wholeClaimed = false;
			t.dead = false;
			t.fallback = false;
			t.fellBack = true;
			this.opts.log(`transfer: ${t.file.name}: ranges not usable, copying as one stream`);
			return;
		}
		if (t.deadReason) {
			this.hooks.onBytes(-t.ranges.covered());
			await this.closeFh(t);
			this.discard(t);
			this.failTask(t, t.deadReason);
			return;
		}
		if (t.dead || this.quitting()) {
			await this.persist(t, true); // stop or abort: keep what is done, a later run resumes
			await this.closeFh(t);
			return;
		}
		if (t.mode == "ranged" && t.ranges.isComplete(t.file.size)) { this.startFinisher(t, false); }
	}

	private startFinisher(t: Task, resumedComplete: boolean): void {
		if (t.finishing) { return; }
		t.finishing = true;
		this.finishers++;
		t.status = "running";
		void this.finalizeRanged(t, resumedComplete).finally(() => {
			this.finishers--;
			this.pump();
		});
	}

	private async finalizeRanged(t: Task, fromResume: boolean): Promise<void> {
		try {
			if (fromResume) { t.started = true; this.hook(() => this.hooks.beforeFile(t.file)); }
			if (!t.fh) { t.fh = await fs.promises.open(t.file.part, "r+"); }
			if (t.file.sha256) { await this.verifyHash(t); }
			await t.fh.sync();
			await this.closeFh(t);
			t.status = "done";
			try { fs.unlinkSync(this.metaPath(t)); } catch (e) { /* none */ }
			this.hook(() => this.hooks.onFileDone(t.file));
		} catch (error) {
			const err = toSyncError(error);
			await this.closeFh(t);
			this.hooks.onBytes(-t.ranges.covered());
			this.discard(t);
			this.failTask(t, err);
		}
	}

	private async verifyHash(t: Task): Promise<void> {
		const fh = t.fh;
		if (!fh) { return; }
		const hash = crypto.createHash("sha256");
		const buf = Buffer.allocUnsafe(MiB);
		for (let pos = 0; pos < t.file.size;) {
			const { bytesRead } = await fh.read(buf, 0, Math.min(MiB, t.file.size - pos), pos);
			if (bytesRead <= 0) { break; }
			hash.update(buf.subarray(0, bytesRead));
			pos += bytesRead;
		}
		if (hash.digest("hex") !== t.file.sha256?.toLowerCase()) { throw new SyncError(`checksum mismatch for ${t.file.name}`, false); }
	}

	private async closeFh(t: Task): Promise<void> {
		if (t.persisting) { try { await t.persisting; } catch (e) { /* ignore */ } }
		const fh = t.fh;
		t.fh = null;
		if (fh) { try { await fh.close(); } catch (e) { /* ignore */ } }
	}

	private async closeAll(): Promise<void> {
		for (const t of this.tasks) {
			if (t.fh) {
				if (t.mode == "ranged" && t.status != "done" && t.status != "failed") { await this.persist(t, true); }
				await this.closeFh(t);
			}
		}
	}

	// Writes the done ranges, but only those whose bytes were on disk before the sync (fdatasync first, then the map)
	private async persist(t: Task, force: boolean): Promise<void> {
		if (!t.fh || t.mode != "ranged" || !t.etag) { return; }
		if (t.persisting) { await t.persisting; if (!force) { return; } }
		const fh = t.fh;
		const done = t.ranges.toJSON();
		t.sinceMeta = 0;
		t.lastMeta = Date.now();
		const job = (async (): Promise<void> => {
			try { await fh.datasync(); } catch (e) { /* the file system may not support it */ }
			writeFileAtomic(this.metaPath(t), JSON.stringify({
				version: 1, name: t.file.name, size: t.file.size, etag: t.etag, sha256: t.file.sha256, done,
			}), 0o600);
		})();
		t.persisting = job;
		try { await job; } catch (e) { /* a failed meta write only loses resume */ } finally { if (t.persisting === job) { t.persisting = null; } }
	}

	private maybePersist(t: Task): void {
		if (t.persisting) { return; }
		if (t.sinceMeta >= this.persistBytes || Date.now() - t.lastMeta >= this.persistMs) { void this.persist(t, false); }
	}

	// -- writing --------------------------------------------------------------------------------------------------

	private async writeAt(fh: FileHandle, buf: Buffer, n: number, position: number): Promise<void> {
		let off = 0;
		while (off < n) {
			const { bytesWritten } = await fh.write(buf, off, n - off, position + off);
			if (bytesWritten <= 0) { throw new Error("zero-length write"); }
			off += bytesWritten;
		}
	}

	// A fresh .part (an old leftover or a symlink is removed first; the file itself is created exclusively)
	private async openFresh(part: string): Promise<FileHandle> {
		try { fs.unlinkSync(part); } catch (e) { /* none */ }
		return fs.promises.open(part, "wx+", 0o644); // read access too: a big file is read back for its SHA-256
	}

	// -- whole file: one GET, one stream ---------------------------------------------------------------------------

	private async runWhole(t: Task, first?: Resp): Promise<void> {
		const file = t.file;
		let pending = first;
		for (let attempt = 0; ; attempt++) {
			this.quitCheck();
			let fh: FileHandle | null = null;
			try {
				const resp = pending ?? await this.open(file.url, {}, [200]);
				pending = undefined;
				t.counted = 0;
				fh = await this.openFresh(file.part);
				await this.streamWhole(t, fh, resp);
				await fh.close();
				fh = null;
				t.status = "done";
				this.hook(() => this.hooks.onFileDone(file));
				return;
			} catch (error) {
				this.hooks.onBytes(-t.counted);
				t.counted = 0;
				if (fh) { try { await fh.close(); } catch (e) { /* ignore */ } }
				try { fs.unlinkSync(file.part); } catch (e) { /* none */ }
				const err = toSyncError(error);
				if (err.stopped || !err.retryable || attempt >= MAX_RETRIES) { throw err; }
				this.winErrors++;
				this.opts.log(`transfer: ${file.name}: ${err.message}, retrying`);
				await this.sleep(this.retryBaseMs * Math.pow(2, attempt));
			}
		}
	}

	private async streamWhole(t: Task, fh: FileHandle, resp: Resp): Promise<void> {
		const file = t.file;
		const hash = file.sha256 ? crypto.createHash("sha256") : null;
		const buf = this.acquire();
		let fill = 0;
		let pos = 0;
		try {
			for await (const raw of resp.res) {
				this.quitCheck();
				const chunk = raw as Buffer;
				hash?.update(chunk);
				for (let off = 0; off < chunk.length;) {
					const n = Math.min(chunk.length - off, buf.length - fill);
					chunk.copy(buf, fill, off, off + n);
					fill += n;
					off += n;
					if (fill === buf.length) { await this.flushWhole(t, fh, buf, fill, pos); pos += fill; fill = 0; }
				}
			}
			if (fill > 0) { await this.flushWhole(t, fh, buf, fill, pos); pos += fill; fill = 0; }
		} finally {
			this.release(buf);
		}
		if (file.size > 0 && pos !== file.size) { throw new SyncError(`size mismatch for ${file.name}`, false); }
		if (hash && hash.digest("hex") !== file.sha256?.toLowerCase()) { throw new SyncError(`checksum mismatch for ${file.name}`, false); }
	}

	private async flushWhole(t: Task, fh: FileHandle, buf: Buffer, n: number, pos: number): Promise<void> {
		await this.writeAt(fh, buf, n, pos);
		t.counted += n;
		this.account(n);
	}

	// -- big file: the first request decides whether ranges work -----------------------------------------------------

	private async runPilot(t: Task): Promise<void> {
		const file = t.file;
		this.quitCheck();
		if (this.serverRanges === false) { t.mode = "whole"; t.wholeClaimed = true; await this.runWhole(t); return; }
		const size = file.size;
		const s0 = Math.min(size, this.segmentSize(size, Math.max(2, this.k)));
		const resp = await this.openRetry(file.url, { Range: `bytes=0-${s0 - 1}` }, [200, 206]);
		const cr = parseContentRange(headerOf(resp.headers, "content-range"));
		const etag = headerOf(resp.headers, "etag");
		if (resp.status === 200 || !cr) {
			// no ranges (an old server): this answer is the whole file, take it as one stream
			t.mode = "whole";
			if (resp.status === 200) {
				this.serverRanges = false;
				t.wholeClaimed = true;
				await this.runWhole(t, resp);
			} else {
				resp.res.destroy();
			}
			return;
		}
		if (cr.start !== 0 || cr.total !== size || cr.end !== s0 - 1) { resp.res.destroy(); throw restartError(`${file.name}: unexpected Content-Range`); }
		if (!isStrongEtag(etag)) {
			// ranges but no strong validator: not safe to resume or to split, one stream it is
			resp.res.destroy();
			t.mode = "whole";
			return;
		}
		let fh: FileHandle | null = null;
		try {
			fh = await this.openFresh(file.part);
			await fh.truncate(size); // preallocate (sparse): the final size is fixed, writes are positional
		} catch (error) {
			resp.res.destroy();
			if (fh) { try { await fh.close(); } catch (e) { /* ignore */ } }
			try { fs.unlinkSync(file.part); } catch (e) { /* none */ }
			throw error;
		}
		this.serverRanges = true;
		t.fh = fh;
		t.etag = etag;
		t.mode = "ranged";
		const seg0: Seg = { start: 0, end: s0, pos: 0, received: 0, claimed: true };
		t.segs.push(seg0);
		this.planRest(t, s0);
		this.pump(); // the other workers can start on the rest of the file now
		try {
			await this.streamSegment(t, seg0, resp);
		} catch (error) {
			const err = toSyncError(error);
			if (error instanceof TaskDead || err.stopped || !err.retryable) { throw error; }
			this.winErrors++;
			await this.sleep(this.retryBaseMs);
		}
		await this.runSegment(t, seg0);
	}

	private planRest(t: Task, from: number): void {
		const size = t.file.size;
		const s = this.segmentSize(size, Math.max(2, this.k));
		for (let start = from; start < size; start += s) {
			t.segs.push({ start, end: Math.min(size, start + s), pos: start, received: start, claimed: false });
		}
	}

	// open() with the usual retries for connection problems (the file transfers retry as a whole)
	private async openRetry(url: string, headers: Record<string, string>, accepted: readonly number[]): Promise<Resp> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.open(url, headers, accepted);
			} catch (error) {
				const err = toSyncError(error);
				if (err.stopped || !err.retryable || attempt >= MAX_RETRIES) { throw err; }
				this.winErrors++;
				await this.sleep(this.retryBaseMs * Math.pow(2, attempt));
			}
		}
	}

	// A segment, with retries; what is already written stays (the next try asks only for the rest)
	private async runSegment(t: Task, seg: Seg): Promise<void> {
		for (let attempt = 0; ; attempt++) {
			this.quitCheck();
			if (t.dead) { throw new TaskDead(); }
			if (seg.pos >= seg.end) { this.dropSeg(t, seg); return; }
			await this.ensureOpen(t);
			try {
				await this.streamSegment(t, seg);
				this.dropSeg(t, seg);
				return;
			} catch (error) {
				if (error instanceof TaskDead) { throw error; }
				const err = toSyncError(error);
				if (err.status === 416 || err.status === 412) { throw restartError(`${t.file.name}: the server refused the range`); }
				if (err.stopped || !err.retryable || attempt >= MAX_RETRIES) { throw err; }
				this.winErrors++;
				this.opts.log(`transfer: ${t.file.name} [${seg.pos}-${seg.end}]: ${err.message}, retrying`);
				await this.sleep(this.retryBaseMs * Math.pow(2, attempt));
			}
		}
	}

	// A resumed file: the .part is opened by the first segment that needs it
	private async ensureOpen(t: Task): Promise<void> {
		if (t.fh) { return; }
		t.opening ??= (async (): Promise<void> => { t.fh = await fs.promises.open(t.file.part, "r+"); })();
		await t.opening;
	}

	private dropSeg(t: Task, seg: Seg): void {
		const i = t.segs.indexOf(seg);
		if (i >= 0) { t.segs.splice(i, 1); }
	}

	private async streamSegment(t: Task, seg: Seg, first?: Resp): Promise<void> {
		const fh = t.fh;
		if (!fh) { throw new TaskDead(); }
		let resp = first;
		if (!resp) {
			seg.received = seg.pos;
			const headers: Record<string, string> = { Range: `bytes=${seg.pos}-${seg.end - 1}` };
			if (t.etag) { headers["If-Range"] = t.etag; }
			resp = await this.open(t.file.url, headers, [200, 206]);
			if (resp.status !== 206) { resp.res.destroy(); throw restartError(`${t.file.name}: the server ignored the range request`); }
			const cr = parseContentRange(headerOf(resp.headers, "content-range"));
			const etag = headerOf(resp.headers, "etag");
			if (!cr || cr.start !== seg.pos || cr.total !== t.file.size || (etag && etag !== t.etag)) {
				resp.res.destroy();
				throw restartError(`${t.file.name}: the file changed or the range answer is wrong`);
			}
		}
		const buf = this.acquire();
		let fill = 0;
		try {
			for await (const raw of resp.res) {
				this.quitCheck();
				if (t.dead) { throw new TaskDead(); }
				const chunk = raw as Buffer;
				for (let off = 0; off < chunk.length;) {
					const room = seg.end - seg.received;
					if (room <= 0) { break; } // the tail was taken by another worker
					const n = Math.min(chunk.length - off, room, buf.length - fill);
					chunk.copy(buf, fill, off, off + n);
					fill += n;
					off += n;
					seg.received += n;
					if (fill === buf.length) { await this.flushSeg(t, fh, seg, buf, fill); fill = 0; }
				}
				if (seg.received >= seg.end) { break; } // done (the for await destroys the rest of the answer)
			}
			if (fill > 0) { await this.flushSeg(t, fh, seg, buf, fill); fill = 0; }
		} finally {
			this.release(buf);
		}
		if (seg.pos < seg.end) { throw new SyncError("connection lost: the answer ended early", true); }
	}

	private async flushSeg(t: Task, fh: FileHandle, seg: Seg, buf: Buffer, n: number): Promise<void> {
		await this.writeAt(fh, buf, n, seg.pos);
		t.ranges.add(seg.pos, seg.pos + n);
		seg.pos += n;
		t.sinceMeta += n;
		this.account(n);
		this.maybePersist(t);
	}
}
