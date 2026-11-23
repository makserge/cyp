// End to end: a real /spectrum WebSocket server (spectrum.ts attach), a real FIFO with a 1 kHz tone written into it and
// real WebSocket clients. Regression test for "the spectrum does not work at all": the audio was read but never reached the
// page, because the websocket library's sendBytes throws for a plain Uint8Array and the error was swallowed.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import { decodePcm } from "../spectrum-frame.js";
import type { PcmFrame } from "../spectrum-frame.js";

interface WsMessage { type: "utf8" | "binary"; utf8Data?: string; binaryData?: Buffer }
interface WsConnection {
	on(event: "message", listener: (message: WsMessage) => void): void;
	sendUTF(data: string): void;
	close(): void;
}
interface WsClient {
	on(event: "connect", listener: (connection: WsConnection) => void): void;
	on(event: "connectFailed", listener: (error: unknown) => void): void;
	connect(url: string): void;
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyp-spws-"));
const fifo = path.join(dir, "spectrum.fifo");
let haveFifo = process.platform != "win32";
if (haveFifo) {
	try { execFileSync("mkfifo", [fifo]); } catch (e) { haveFifo = false; }
}
process.env["SPECTRUM_FIFO"] = fifo;

// Energy of `frequency` in the samples (Goertzel), to tell a 1 kHz tone from the neighbouring 3 kHz
function energyAt(samples: number[], rate: number, frequency: number): number {
	const w = 2 * Math.PI * frequency / rate;
	let s1 = 0, s2 = 0;
	for (const x of samples) { const s = x + 2 * Math.cos(w) * s1 - s2; s2 = s1; s1 = s; }
	return (s1 * s1 + s2 * s2 - 2 * Math.cos(w) * s1 * s2) / samples.length;
}

test("a page that wants audio gets raw mono audio of the FIFO, a second page gets it too from the one FIFO reader, a hidden page gets none", { skip: !haveFifo, timeout: 30000 }, async () => {
	const spectrum = await import("../spectrum.js");
	const { client: WebSocketClient } = require("websocket") as { client: new () => WsClient };

	const server = http.createServer();
	const upgrades = http.createServer();
	server.on("upgrade", (request, socket, head) => { upgrades.emit("upgrade", request, socket, head); });
	spectrum.attach(upgrades, () => true);
	await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;

	const open = async () => {
		const connection = await new Promise<WsConnection>((resolve, reject) => {
			const client = new WebSocketClient();
			client.on("connect", resolve);
			client.on("connectFailed", reject);
			client.connect(`ws://127.0.0.1:${port}/spectrum`);
		});
		const got = { pcm: [] as PcmFrame[], bytes: 0, other: 0, states: 0 };
		connection.on("message", message => {
			if (message.type == "utf8") { got.states++; return; }
			if (!message.binaryData) { return; }
			const b = message.binaryData;
			const buffer = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
			const f = decodePcm(buffer);
			if (f) { got.pcm.push(f); got.bytes += b.length; } else { got.other++; }
		});
		return { connection, got };
	};

	const writer = fs.openSync(fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
	let feeder: NodeJS.Timeout | null = null;
	const connections: WsConnection[] = [];
	try {
		const a = await open();
		const b = await open();
		connections.push(a.connection, b.connection);
		a.connection.sendUTF(JSON.stringify({ visible: true }));
		b.connection.sendUTF(JSON.stringify({ visible: true }));

		let phase = 0;
		const chunk = Buffer.alloc(4410 * 4); // 100 ms of 44100:16:2, 1 kHz
		feeder = setInterval(() => {
			for (let i = 0; i < 4410; i++) {
				const v = Math.round(Math.sin(phase) * 16000);
				phase += 2 * Math.PI * 1000 / 44100;
				chunk.writeInt16LE(v, i * 4);
				chunk.writeInt16LE(v, i * 4 + 2);
			}
			try { fs.writeSync(writer, chunk); } catch (e) { /* pipe full: the reader is behind */ }
		}, 100);

		const deadline = Date.now() + 15000;
		while (Date.now() < deadline && (a.got.pcm.length < 40 || b.got.pcm.length < 40)) { await new Promise(r => setTimeout(r, 50)); }
		assert.ok(a.got.pcm.length >= 40, `expected audio chunks, got ${a.got.pcm.length}`);
		assert.ok(b.got.pcm.length >= 40, `expected audio chunks for the other page, got ${b.got.pcm.length}`);
		assert.equal(a.got.other + b.got.other, 0);

		const frames = a.got.pcm;
		assert.ok(frames.every(f => f.channels == 1 && f.rate == 44100), "mono, 44100 Hz");
		assert.ok(frames.every(f => f.samples.length == 1764), "chunks of 40 ms");
		for (let i = 1; i < frames.length; i++) { assert.equal(frames[i]!.seq, (frames[i - 1]!.seq + 1) >>> 0, "contiguous sequence numbers"); }
		const samples = frames.flatMap(f => Array.from(f.samples));
		const peak = Math.max(...samples.map(Math.abs));
		assert.ok(peak > 15000 && peak <= 16001, `peak ${peak}, the tone's amplitude is 16000`);
		const at1k = energyAt(samples, 44100, 1000);
		assert.ok(at1k > 20 * energyAt(samples, 44100, 3000) && at1k > 20 * energyAt(samples, 44100, 400), "the audio is the 1 kHz tone");
		// the stream stays within the budget: 25 chunks a second of 3540 bytes (88.5 kB/s, 0.71 Mbit/s) plus nothing else
		assert.equal(a.got.bytes, frames.length * 3540);

		// a page that says it does not want frames gets none any more (a few in flight may still arrive)
		a.connection.sendUTF(JSON.stringify({ visible: false }));
		await new Promise(r => setTimeout(r, 300));
		const before = a.got.pcm.length;
		await new Promise(r => setTimeout(r, 600));
		assert.equal(a.got.pcm.length, before, "no audio while the page is hidden");
		assert.ok(b.got.pcm.length > 40, "the other page still gets its audio");
	} finally {
		for (const c of connections) { c.close(); }
		if (feeder) { clearInterval(feeder); }
		try { fs.closeSync(writer); } catch (e) { /* closed */ }
		await new Promise(r => setTimeout(r, 300));
		server.close();
		server.closeAllConnections();
	}
});

test("sendBytes needs a Buffer: the library throws for a plain Uint8Array (why spectrum.ts wraps the frame)", () => {
	const { connection: Connection } = require("websocket") as { connection: { prototype: { sendBytes(this: unknown, data: unknown): void } } };
	assert.throws(() => Connection.prototype.sendBytes.call({ _debug() {} }, new Uint8Array(4)), /Buffer/);
});
