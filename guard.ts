// Request guards of the server (pure, tested in test/guard.test.ts): Host allow-list against DNS rebinding,
// Origin check against cross-site requests, JSON content type for every POST, a safe URL parser, and the policy
// of the global error guard. cyp has no login, so these checks are what keeps a web page opened on another device of
// the network from driving it.
import * as os from "os";
import type * as http from "http";

export interface Rejection {
	status: number;
	error: string;
}

// Splits a Host header ("name", "name:8080", "[::1]:8080", "127.0.0.1:80") into a lower-case hostname (without
// brackets) and the port ("" when absent). Returns null for anything that does not look like a host.
export function parseHost(value: string): { hostname: string; port: string } | null {
	const text = value.trim().toLowerCase();
	let match = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/.exec(text);
	if (!match) { match = /^([a-z0-9._-]+)(?::(\d{1,5}))?$/.exec(text); }
	if (!match || !match[1]) { return null; }
	return { hostname: match[1], port: match[2] ?? "" };
}

// localhost, loopback, the own host name and the addresses of the own network interfaces, plus extra names
// (the ALLOWED_HOSTS environment variable, comma separated, for a proxy or a DNS name)
export function allowedHostnames(extra: string | undefined = process.env["ALLOWED_HOSTS"]): Set<string> {
	const names = new Set<string>(["localhost", "127.0.0.1", "::1"]);
	const hostname = os.hostname().toLowerCase();
	if (hostname) { names.add(hostname); names.add(`${hostname}.local`); }
	for (const list of Object.values(os.networkInterfaces())) {
		for (const entry of list ?? []) { names.add(entry.address.toLowerCase().replace(/%.*$/, "")); }
	}
	for (const name of (extra ?? "").split(",")) {
		const parsed = parseHost(name);
		if (parsed) { names.add(parsed.hostname); }
	}
	return names;
}

export function hostAllowed(hostHeader: string | undefined, allowed: ReadonlySet<string>): boolean {
	if (!hostHeader) { return false; }
	const parsed = parseHost(hostHeader);
	return parsed !== null && allowed.has(parsed.hostname);
}

// No Origin header: a client that is not a browser page (curl, an app): fine. With one, it must be this same host and port.
export function originAllowed(origin: string | undefined, hostHeader: string | undefined): boolean {
	if (origin === undefined) { return true; }
	if (!hostHeader) { return false; }
	try {
		const url = new URL(origin);
		if (url.protocol != "http:" && url.protocol != "https:") { return false; }
		return url.host.toLowerCase() == hostHeader.trim().toLowerCase();
	} catch (e) {
		return false; // "null" and other garbage
	}
}

export function isJsonContentType(value: string | undefined): boolean {
	return /^application\/json\s*(;|$)/i.test((value ?? "").trim());
}

export interface RequestInfo {
	method: string;
	host: string | undefined;
	origin: string | undefined;
	contentType: string | undefined;
}

// Decision for a plain HTTP request: null = go on. Every request needs an allowed Host and a matching Origin (if
// any); a request that changes something (not GET/HEAD) also needs the JSON content type.
export function checkRequest(info: RequestInfo, allowed: ReadonlySet<string>): Rejection | null {
	if (!hostAllowed(info.host, allowed)) {
		return { status: 421, error: "unknown Host: open cyp by its address or host name, or add the name to ALLOWED_HOSTS" };
	}
	if (!originAllowed(info.origin, info.host)) { return { status: 403, error: "cross-site request refused" }; }
	const changes = info.method != "GET" && info.method != "HEAD";
	if (changes && !isJsonContentType(info.contentType)) { return { status: 415, error: "Content-Type must be application/json" }; }
	return null;
}

// Decision for a WebSocket upgrade (browsers cannot set Content-Type there: Host and Origin only)
export function checkUpgrade(info: Pick<RequestInfo, "host" | "origin">, allowed: ReadonlySet<string>): Rejection | null {
	if (!hostAllowed(info.host, allowed)) { return { status: 421, error: "unknown Host" }; }
	if (!originAllowed(info.origin, info.host)) { return { status: 403, error: "cross-site request refused" }; }
	return null;
}

export function infoOf(request: http.IncomingMessage): RequestInfo {
	return {
		method: request.method ?? "GET",
		host: request.headers.host,
		origin: request.headers.origin,
		contentType: request.headers["content-type"],
	};
}

// The parsed URL of a request, or null when it cannot be parsed (such as "//", which new URL() throws on) or is
// not a plain path. A throw here used to end the process.
export function safeUrl(raw: string | undefined): URL | null {
	const text = raw ?? "/";
	if (!text.startsWith("/") || text.startsWith("//")) { return null; }
	try {
		return new URL(text, "http://localhost");
	} catch (e) {
		return null;
	}
}

// Policy of the global uncaughtException / unhandledRejection guard: keep serving, except for errors at which
// continuing makes no sense (the port cannot be opened) or when errors come in a flood (let systemd restart us)
const FATAL_CODES = ["EADDRINUSE", "EACCES", "EADDRNOTAVAIL"];

export class ErrorPolicy {
	private times: number[] = [];

	constructor(private limit = 20, private windowMs = 60_000) {}

	// true: the process should exit
	shouldExit(error: unknown, now = Date.now()): boolean {
		const code = (error as NodeJS.ErrnoException | null)?.code;
		if (typeof code == "string" && FATAL_CODES.includes(code)) { return true; }
		this.times = this.times.filter(t => now - t < this.windowMs);
		this.times.push(now);
		return this.times.length > this.limit;
	}
}

export function installProcessGuards(log: (message: string) => void = console.log, policy = new ErrorPolicy()): void {
	const handle = (kind: string) => (error: unknown) => {
		log(`${kind}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
		if (policy.shouldExit(error)) {
			log("fatal error or too many errors: exiting (systemd Restart=on-failure starts cyp again)");
			process.exit(1);
		}
	};
	process.on("uncaughtException", handle("uncaught exception"));
	process.on("unhandledRejection", handle("unhandled rejection"));
}
