// The server: serves the page in app/, the MPD bridge (ws2mpd), the app sync (fetcher.ts), the ALSA equaliser
// (eq.ts), the spectrum analyser (spectrum.ts) and the system actions. Compiled to index.js by the Makefile.
import * as fs from "fs";
import * as path from "path";
import * as http from "http";
import * as crypto from "crypto";
import { exec } from "child_process";
import { Server as StaticServer } from "node-static";
import { logging, ws2mpd, type WebSocketRequest } from "ws2mpd";
import * as fetcher from "./fetcher.js";
import * as eq from "./eq.js";
import * as spectrum from "./spectrum.js";
import { allowedHostnames, checkRequest, checkUpgrade, infoOf, installProcessGuards, safeUrl } from "./guard.js";

// A stray error must not stop the music UI: log it and keep serving (a fatal one, or a flood, still exits)
installProcessGuards();

const app = new StaticServer("./app");
const port = Number(process.argv[2] || process.env.PORT || 8080);

// one-time tickets for the WebSocket connections of the page
const tickets: string[] = [];

function handleTicket(request: http.IncomingMessage, response: http.ServerResponse) {
	request.resume().on("end", () => {
		const ticket = crypto.randomBytes(16).toString("hex");
		tickets.push(ticket);
		if (tickets.length > 10) { tickets.shift(); }

		response.setHeader("Content-Type", "application/json");
		response.end(JSON.stringify({ticket}));
	});
}

function handleShutdown(response: http.ServerResponse) {
	console.log("System shutdown requested");
	response.setHeader("Content-Type", "application/json");
	response.end(JSON.stringify({ ok: true }));

	exec("sudo /usr/sbin/shutdown -h now", (error, _stdout, stderr) => {
		if (error) { console.log("Shutdown error", error, stderr); }
	});
}

function handleRefresh(response: http.ServerResponse) {
	console.log("Refresh requested: updating MPD database");
	response.setHeader("Content-Type", "application/json");

	// Answers at once: the update can take minutes, and the page follows it through /library/status.
	// Shares the update with the app sync: a refresh during a sync update waits for it, nothing runs twice
	fetcher.updateLibrary("refresh").then(result => {
		if (!result.ok) { console.log("Refresh error", result.error); }
	});
	response.end(JSON.stringify({ ok: true }));
}

// Host names this server answers to (own addresses change with DHCP: refreshed every few seconds)
let allowed = allowedHostnames();
let allowedAt = Date.now();
function allowedNow(): Set<string> {
	if (Date.now() - allowedAt > 5000) { allowed = allowedHostnames(); allowedAt = Date.now(); }
	return allowed;
}

function reject(response: http.ServerResponse, status: number, error: string) {
	response.writeHead(status, { "Content-Type": "application/json" });
	response.end(JSON.stringify({ ok: false, error }));
}

function onRequest(request: http.IncomingMessage, response: http.ServerResponse) {
	const url = safeUrl(request.url);
	if (!url) { request.resume(); return reject(response, 400, "bad request URL"); }
	// Host allow-list (DNS rebinding), Origin check (other sites), JSON content type on every POST (CSRF)
	const refused = checkRequest(infoOf(request), allowedNow());
	if (refused) { request.resume(); return reject(response, refused.status, refused.error); }
	if (fetcher.handle(request, response, url)) { return; }
	if (eq.handle(request, response, url)) { return; }
	if (spectrum.handle(request, response, url)) { return; }

	const method = request.method;
	const pathname = url.pathname;

	if (method == "POST" && pathname == "/ticket") { return handleTicket(request, response); }
	if (method == "POST" && pathname == "/shutdown") { return handleShutdown(response); }
	if (method == "POST" && pathname == "/refresh") { return handleRefresh(response); }

	request.on("end", () => app.serve(request, response)).resume();
}

// ws2mpd asks this for every WebSocket connection: each page gets its own ticket, used once
function requestValidator(request: WebSocketRequest): boolean {
	const ticket = request.resourceURL.query["ticket"];
	const index = tickets.indexOf(ticket ?? "");
	if (index > -1) {
		tickets.splice(index, 1);
		return true;
	}
	return false;
}

// MPD passwords by "host:port", from passwords.json next to this file (optional)
function loadPasswords(): Record<string, string> {
	try {
		const data: unknown = JSON.parse(fs.readFileSync(path.join(__dirname, "passwords.json"), "utf8"));
		if (typeof data == "object" && data !== null && !Array.isArray(data)) {
			const passwords: Record<string, string> = {};
			for (const [server, password] of Object.entries(data)) {
				if (typeof password == "string") { passwords[server] = password; }
			}
			console.log("loaded passwords.json file");
			return passwords;
		}
	} catch (e) {
		// no file
	}
	console.log("no passwords.json found");
	return {};
}

// Logs when this process stops answering for a moment, to tell a busy server from a busy device
let lastTick = Date.now();
setInterval(() => {
	const now = Date.now();
	const lag = now - lastTick - 1000;
	lastTick = now;
	if (lag > 500) { console.log(`server was busy for ${lag} ms`); }
}, 1000).unref();

const httpServer = http.createServer(onRequest).listen(port, "0.0.0.0");
const passwords = loadPasswords();

// Two WebSocket servers share the one port: /spectrum goes to the spectrum analyser, everything else to the
// MPD bridge. Each gets its own (never listening) server object that only receives its own upgrade requests.
const mpdUpgrades = http.createServer();
const spectrumUpgrades = http.createServer();
httpServer.on("upgrade", (request, socket, head) => {
	const url = safeUrl(request.url);
	const refused = url ? checkUpgrade(infoOf(request), allowedNow()) : { status: 400, error: "bad request URL" };
	if (!url || refused) {
		socket.write(`HTTP/1.1 ${refused?.status ?? 400} Refused
Connection: close
Content-Length: 0

`);
		socket.destroy();
		return;
	}
	(url.pathname.endsWith("/spectrum") ? spectrumUpgrades : mpdUpgrades).emit("upgrade", request, socket, head);
});
ws2mpd(mpdUpgrades, requestValidator, passwords);
spectrum.attach(spectrumUpgrades, requestValidator);
logging(false);
fetcher.startTimer();
const eqProblem = eq.problem();
if (eqProblem) { console.log("equaliser:", eqProblem); }
eq.restore().catch(error => console.log("equaliser:", error));
