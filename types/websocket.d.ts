// websocket (WebSocket server used by ws2mpd) has no type definitions: this declares the parts cyp uses for /spectrum
declare module "websocket" {
	import type { Server, IncomingMessage } from "http";
	import type { Socket } from "net";

	export interface Message {
		type: "utf8" | "binary";
		utf8Data?: string;
	}

	export interface Connection {
		socket: Socket;
		sendUTF(data: string): void;
		sendBytes(data: Buffer): void; // a Buffer only: the library throws for a plain Uint8Array
		close(reasonCode?: number, description?: string): void;
		on(event: "message", listener: (message: Message) => void): void;
		on(event: "close" | "error", listener: () => void): void;
	}

	export interface Request {
		origin: string;
		httpRequest: IncomingMessage;
		resourceURL: { query: Record<string, string | undefined> };
		accept(): Connection;
		reject(httpStatus?: number, reason?: string): void;
	}

	export class server {
		constructor(config: { httpServer: Server; autoAcceptConnections: boolean; maxReceivedFrameSize?: number; maxReceivedMessageSize?: number });
		on(event: "request", listener: (request: Request) => void): void;
	}
}
