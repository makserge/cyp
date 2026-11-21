// Speed and time-left estimate of the app sync. Pure functions (no DOM, no clock): the page passes the time in,
// so the maths can be tested with plain node (test/eta.test.ts).

export interface Sample {
	t: number; // ms
	bytes: number; // total bytes copied at t
}

// Samples of the last `windowMs`; the page adds one per poll
export const SPEED_WINDOW_MS = 15000;
const MIN_SPAN_MS = 1500; // a speed from less than this is too noisy to show

// Adds a sample and drops those older than the window. A drop of the byte count (a new sync started) clears the window.
export function addSample(samples: Sample[], sample: Sample, windowMs = SPEED_WINDOW_MS): Sample[] {
	const last = samples[samples.length - 1];
	const kept = last && sample.bytes < last.bytes ? [] : samples.filter(s => sample.t - s.t <= windowMs);
	kept.push(sample);
	return kept;
}

// Bytes per second over the window, or null when there is not enough data yet
export function speedOf(samples: readonly Sample[]): number | null {
	const first = samples[0];
	const last = samples[samples.length - 1];
	if (!first || !last) { return null; }
	const span = last.t - first.t;
	if (span < MIN_SPAN_MS) { return null; }
	return Math.max(0, (last.bytes - first.bytes) / (span / 1000));
}

// Seconds left, or null when it cannot be known: unknown total, no speed yet, or the transfer stands still
export function etaSeconds(bytesLeft: number, speed: number | null, totalKnown: boolean): number | null {
	if (!totalKnown || speed === null || speed < 1) { return null; }
	if (bytesLeft <= 0) { return 0; }
	return bytesLeft / speed;
}

// "about 3 min left"
export function formatEta(seconds: number | null): string {
	if (seconds === null) { return ""; }
	if (seconds < 10) { return "a few seconds left"; }
	if (seconds < 45) { return "less than a minute left"; }
	if (seconds < 90) { return "about 1 min left"; }
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) { return `about ${minutes} min left`; }
	const hours = Math.floor(minutes / 60);
	const rest = Math.round((seconds - hours * 3600) / 60);
	if (rest == 60) { return `about ${hours + 1} h left`; }
	return rest == 0 ? `about ${hours} h left` : `about ${hours} h ${rest} min left`;
}

export function formatSpeed(bytesPerSecond: number | null): string {
	if (bytesPerSecond === null) { return ""; }
	if (bytesPerSecond >= 1024 * 1024) { return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`; }
	return `${Math.round(bytesPerSecond / 1024)} kB/s`;
}

export interface ProgressInput {
	running: boolean;
	stopped: boolean; // ended by the user
	failed: boolean; // ended with an error
	finished: boolean; // ended normally
	bytesDone: number;
	bytesTotal: number;
	bytesUnknown: boolean;
	filesDone: number;
	filesTotal: number;
}

export type BarState = "running" | "indeterminate" | "done" | "stopped" | "failed" | "idle";

export interface ProgressView {
	state: BarState;
	fraction: number | null; // 0..1, null = indeterminate
	text: string; // "42% · 120.3 of 320.0 MB · 2 of 5 files · 2.4 MB/s · about 3 min left"
}

const megabytes = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);

// What the bar and the line under it show. Unknown total (no sizes, or nothing to copy yet): an indeterminate bar
// without a percentage or a time estimate.
export function progressView(p: ProgressInput, speed: number | null): ProgressView {
	const totalKnown = p.bytesTotal > 0 && !p.bytesUnknown;
	const fraction = totalKnown ? Math.min(1, Math.max(0, p.bytesDone / p.bytesTotal)) : null;
	const files = p.filesTotal > 0 ? `${Math.min(p.filesDone, p.filesTotal)} of ${p.filesTotal} files` : "";

	if (p.running) {
		const parts: string[] = [];
		if (fraction !== null) {
			parts.push(`${Math.floor(fraction * 100)}%`);
			parts.push(`${megabytes(p.bytesDone)} of ${megabytes(p.bytesTotal)} MB`);
		} else if (p.bytesDone > 0) {
			parts.push(`${megabytes(p.bytesDone)} MB`);
		}
		if (files) { parts.push(files); }
		const rate = formatSpeed(speed);
		if (rate) { parts.push(rate); }
		const eta = formatEta(fraction === null ? null : etaSeconds(p.bytesTotal - p.bytesDone, speed, true));
		if (eta) { parts.push(eta); }
		return { state: fraction === null ? "indeterminate" : "running", fraction, text: parts.join(" · ") };
	}
	if (p.failed) { return { state: "failed", fraction, text: "Failed" }; }
	if (p.stopped) { return { state: "stopped", fraction, text: `Stopped${files ? ` · ${files}` : ""}` }; }
	if (p.finished) {
		const size = p.bytesDone > 0 ? ` · ${megabytes(p.bytesDone)} MB` : "";
		return { state: "done", fraction: 1, text: `Done${files ? ` · ${files}` : ""}${size}` };
	}
	return { state: "idle", fraction: 0, text: "" };
}
