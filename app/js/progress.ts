// Pure helpers of the player's elapsed time and progress bar (no DOM, so they are unit tested).
// A song has a known duration only when it is a finite number above zero: an internet radio stream, a missing
// field, 0, NaN or Infinity are all "unknown", and then there is nothing to seek in and no bar to draw.


export function isKnownDuration(duration: unknown): duration is number {
	return typeof duration == "number" && Number.isFinite(duration) && duration > 0;
}

// The duration as MPD reports it (a string, maybe missing); 0 when unknown
export function parseDuration(raw: unknown): number {
	if (raw === undefined || raw === null || raw === "") { return 0; }
	const duration = Number(raw);
	return isKnownDuration(duration) ? duration : 0;
}

// A finite, non-negative number of seconds, whatever came in
export function safeElapsed(elapsed: unknown): number {
	const value = Number(elapsed);
	return (Number.isFinite(value) && value > 0) ? value : 0;
}

// The elapsed time to show: the one reported by the server, plus the time since then while playing
export function elapsedNow(base: number, baseAt: number, now: number, playing: boolean, hasSong: boolean): number {
	if (!hasSong) { return 0; }
	return safeElapsed(safeElapsed(base) + (playing ? Math.max(0, now - baseAt) / 1000 : 0));
}

// Where the progress bar of the current song is, always a finite number from 0 to 1 (0 when the duration is unknown)
export function progressFraction(elapsed: unknown, duration: unknown): number {
	if (!isKnownDuration(duration)) { return 0; }
	return Math.min(1, safeElapsed(elapsed) / duration);
}

// The slider and the duration are shown only for a song with a known duration
export function showTimeline(duration: unknown, hasSong: boolean): boolean {
	return hasSong && isKnownDuration(duration);
}

// A seek position that can be sent to MPD, or null when seeking makes no sense (unknown duration, bad position)
export function seekTarget(position: unknown, duration: unknown): number | null {
	if (!isKnownDuration(duration)) { return null; }
	const value = Number(position);
	if (!Number.isFinite(value)) { return null; }
	return Math.min(duration, Math.max(0, value));
}

// The elapsed time ticks only while MPD plays and the system is not going down
export function shouldTick(state: string | undefined, shuttingDown: boolean): boolean {
	return state == "play" && !shuttingDown;
}


// The timers the ticker needs (window.setInterval and clearInterval in the page)
export interface Timers {
	set(cb: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

// A repeating timer that can be stopped: start() while it runs does not make a second one
export class Ticker {
	protected handle: unknown = null;
	protected active = false;

	constructor(protected cb: () => void, protected period: number, protected timers: Timers) {}

	get running(): boolean { return this.active; }

	start(): void {
		if (this.active) { return; }
		this.active = true;
		this.handle = this.timers.set(this.cb, this.period);
	}

	stop(): void {
		if (!this.active) { return; }
		this.active = false;
		this.timers.clear(this.handle);
		this.handle = null;
	}
}
