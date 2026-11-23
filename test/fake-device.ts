// A fake device app / add-on for the transfer tests: the same HTTP protocol (listing, files with Range, probe) with
// switches for old-server behaviour and injected faults. Not a test file itself.
import * as crypto from "crypto";
import * as http from "http";

export const MiB = 1024 * 1024;

export type Fault =
	| { status: number; retryAfter?: string } // answer with this status instead of the file
	| { dropAfter: number } // send this many body bytes, then kill the connection
	| { stall: true }; // never answer

export interface RequestInfo {
	path: string;
	range: string | null;
	ifRange: string | null;
	index: number; // how many requests for this path came before (0 = first)
	rangeStart: number | null;
}

export interface DeviceOptions {
	key?: string;
	ranges?: boolean; // Accept-Ranges and Range support (default true)
	strongEtag?: boolean; // a strong ETag per file (default true)
	probe?: boolean; // GET /api/probe (default true)
	keepAlive?: boolean; // false: "Connection: close" on every answer, like the old box server (default true)
	maxStreamsHeader?: number | null; // X-Max-Streams on every answer (default 8; null = no header, an old server)
	sha?: "good" | "wrong" | "none"; // sha256 in the listing (default none)
	perStreamRate?: number; // bytes per second of one connection (default unlimited)
	globalRate?: number; // bytes per second of the whole link (default unlimited)
	limit?: number; // more than this many files in flight at once: 503 with Retry-After: 0
	ignoreIfRange?: boolean; // serve the range even when If-Range does not match (a broken server)
	rangeAs200?: boolean; // answer a Range request with the whole file and 200 (a server that ignores Range, but says it supports it)
	fault?: (info: RequestInfo) => Fault | undefined;
}

export class FakeDevice {
	files = new Map<string, { data: Buffer; etag: string }>();
	requests: RequestInfo[] = [];
	connections = 0;
	inFlight = 0;
	maxInFlight = 0;
	probeBytes = 0;
	private seen = new Map<string, number>();
	private server: http.Server;
	private globalNext = 0;
	port = 0;
	opts: DeviceOptions;

	constructor(opts: DeviceOptions = {}) {
		this.opts = opts;
		this.server = http.createServer((req, res) => { this.handle(req, res).catch(() => { res.destroy(); }); });
		this.server.on("connection", () => { this.connections++; });
	}

	get url(): string { return `http://127.0.0.1:${this.port}`; }
	get key(): string { return this.opts.key ?? "k".repeat(24); }

	async start(): Promise<this> {
		await new Promise<void>(r => this.server.listen(0, "127.0.0.1", r));
		this.port = (this.server.address() as { port: number }).port;
		return this;
	}

	stop(): Promise<void> {
		this.server.closeAllConnections();
		return new Promise(r => this.server.close(() => r()));
	}

	add(name: string, data: Buffer | number, version = 1): Buffer {
		const buf = typeof data == "number" ? crypto.randomBytes(data) : data;
		this.files.set(name, { data: buf, etag: `"${crypto.createHash("md5").update(buf).digest("hex")}-${version}"` });
		return buf;
	}

	rangeRequests(): RequestInfo[] { return this.requests.filter(r => r.range && r.path.startsWith("/api/v1/files/")); }

	private baseHeaders(res: http.ServerResponse): void {
		if (this.opts.maxStreamsHeader !== null) { res.setHeader("X-Max-Streams", String(this.opts.maxStreamsHeader ?? 8)); }
		if (this.opts.keepAlive === false) { res.setHeader("Connection", "close"); }
	}

	// Sends buf[from, to) paced by the rates
	private async send(res: http.ServerResponse, buf: Buffer, from: number, to: number, dropAfter = -1): Promise<void> {
		const chunk = 64 * 1024;
		let connNext = 0;
		let closed = false;
		res.on("close", () => { closed = true; });
		for (let pos = from; pos < to && !closed;) {
			const n = Math.min(chunk, to - pos);
			if (dropAfter >= 0 && pos - from >= dropAfter) { res.socket?.destroy(); return; }
			const now = Date.now();
			let at = now;
			if (this.opts.perStreamRate) { connNext = Math.max(connNext, now) + n / this.opts.perStreamRate * 1000; at = Math.max(at, connNext); }
			if (this.opts.globalRate) { this.globalNext = Math.max(this.globalNext, now) + n / this.opts.globalRate * 1000; at = Math.max(at, this.globalNext); }
			if (at > now) { await new Promise(r => setTimeout(r, at - now)); }
			if (closed) { return; }
			const end = dropAfter >= 0 ? Math.min(pos + n, from + dropAfter) : pos + n;
			if (!res.write(buf.subarray(pos, end))) { await new Promise<void>(r => { res.once("drain", r); res.once("close", r); }); }
			pos = end;
		}
		if (!closed) { res.end(); }
	}

	private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", "http://x");
		if (req.headers.authorization !== `Bearer ${this.key}`) { res.writeHead(401); res.end(); return; }
		this.baseHeaders(res);

		if (url.pathname == "/api/v1/files") {
			const list = [...this.files].map(([name, f]) => {
				const entry: Record<string, unknown> = { name, size: f.data.length, mtime: 1 };
				if (this.opts.sha == "good") { entry["sha256"] = crypto.createHash("sha256").update(f.data).digest("hex"); }
				if (this.opts.sha == "wrong") { entry["sha256"] = "0".repeat(64); }
				return entry;
			});
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(list));
			return;
		}

		if (url.pathname == "/api/probe") {
			if (this.opts.probe === false) { res.writeHead(404); res.end(); return; }
			const mb = Math.min(256, Math.max(1, Number(url.searchParams.get("mb")) || 1));
			const block = crypto.randomBytes(MiB);
			res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(mb * MiB), "Cache-Control": "no-store" });
			const whole = Buffer.concat(Array.from({ length: Math.min(mb, 8) }, () => block));
			let sent = 0;
			let closed = false;
			res.on("close", () => { closed = true; });
			while (sent < mb * MiB && !closed) {
				const n = Math.min(whole.length, mb * MiB - sent);
				await this.send2(res, whole.subarray(0, n));
				this.probeBytes += n;
				sent += n;
			}
			if (!closed) { res.end(); }
			return;
		}

		const prefix = "/api/v1/files/";
		if (!url.pathname.startsWith(prefix)) { res.writeHead(404); res.end(); return; }
		const name = decodeURIComponent(url.pathname.slice(prefix.length));
		const entry = this.files.get(name);
		const range = (req.headers.range as string | undefined) ?? null;
		const info: RequestInfo = {
			path: url.pathname, range, ifRange: (req.headers["if-range"] as string | undefined) ?? null,
			index: this.seen.get(url.pathname) ?? 0, rangeStart: null,
		};
		this.seen.set(url.pathname, info.index + 1);
		const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
		if (m && m[1] !== "") { info.rangeStart = Number(m[1]); }
		this.requests.push(info);
		if (!entry) { res.writeHead(404); res.end(); return; }

		const fault = this.opts.fault?.(info);
		if (fault && "stall" in fault) { return; }
		if (fault && "status" in fault) {
			res.writeHead(fault.status, fault.retryAfter !== undefined ? { "Retry-After": fault.retryAfter } : {});
			res.end();
			return;
		}
		this.inFlight++;
		this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
		try {
			if (this.opts.limit !== undefined && this.inFlight > this.opts.limit) {
				res.writeHead(503, { "Retry-After": "0" });
				res.end();
				return;
			}
			const data = entry.data;
			const headers: Record<string, string | number> = { "Content-Type": "application/octet-stream" };
			if (this.opts.ranges !== false) { headers["Accept-Ranges"] = "bytes"; }
			if (this.opts.strongEtag !== false && this.opts.ranges !== false) { headers["ETag"] = entry.etag; }
			let start = 0;
			let end = data.length;
			let status = 200;
			if (this.opts.ranges !== false && !this.opts.rangeAs200 && m) {
				const matches = this.opts.ignoreIfRange || !info.ifRange || info.ifRange === entry.etag;
				if (matches) {
					start = m[1] === "" ? Math.max(0, data.length - Number(m[2])) : Number(m[1]);
					end = m[1] === "" || m[2] === "" ? data.length : Math.min(data.length, Number(m[2]) + 1);
					if (start >= data.length) { res.writeHead(416, { "Content-Range": `bytes */${data.length}` }); res.end(); return; }
					status = 206;
					headers["Content-Range"] = `bytes ${start}-${end - 1}/${data.length}`;
				}
			}
			headers["Content-Length"] = end - start;
			res.writeHead(status, headers);
			const drop = fault && "dropAfter" in fault ? fault.dropAfter : -1;
			await this.send(res, data, start, end, drop);
		} finally {
			this.inFlight--;
		}
	}

	// Probe body: paced by the global rate only
	private async send2(res: http.ServerResponse, buf: Buffer): Promise<void> {
		const chunk = 64 * 1024;
		for (let pos = 0; pos < buf.length; pos += chunk) {
			const n = Math.min(chunk, buf.length - pos);
			const now = Date.now();
			let at = now;
			if (this.opts.globalRate) { this.globalNext = Math.max(this.globalNext, now) + n / this.opts.globalRate * 1000; at = this.globalNext; }
			if (at > now) { await new Promise(r => setTimeout(r, at - now)); }
			if (res.destroyed) { return; }
			if (!res.write(buf.subarray(pos, pos + n))) { await new Promise<void>(r => { res.once("drain", r); res.once("close", r); }); }
		}
	}
}
