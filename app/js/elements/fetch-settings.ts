// App sync (fetch from the device app): settings form, Sync now / Stop and live progress.
// Talks to the endpoints of fetcher.ts: /fetch/settings, /fetch/run, /fetch/status, /fetch/stop.
import * as html from "../html.js";
import { addSample, formatSpeed, progressView, speedOf } from "../eta.js";
import type { Sample } from "../eta.js";
import type { ActionResult, FetchProgress, FetchSettingsView, SaveSettingsResult } from "../../../api.js";


// How many error lines the status box shows; the rest are counted
const MAX_ERROR_LINES = 3;

const enabledInput = html.byId("fetch-enabled", HTMLInputElement);
const urlInput = html.byId("fetch-url", HTMLInputElement);
const keyInput = html.byId("fetch-key", HTMLInputElement);
const keyToggle = html.byId("fetch-key-toggle", HTMLButtonElement);
const dirInput = html.byId("fetch-dir", HTMLInputElement);
const dirEffective = html.byId("fetch-dir-effective", HTMLDivElement);
const intervalInput = html.byId("fetch-interval", HTMLInputElement);
const rsgainInput = html.byId("fetch-rsgain", HTMLInputElement);
const maxStreamsInput = html.byId("fetch-max-streams", HTMLInputElement);
const saveButton = html.byId("fetch-save", HTMLButtonElement);
const runButton = html.byId("fetch-run", HTMLButtonElement);
const statusLine = html.byId("fetch-status", HTMLDivElement);
const resultBox = html.byId("fetch-result", HTMLDivElement);
const progressBox = html.byId("fetch-progress", HTMLDivElement);
const bar = html.byId("fetch-bar", HTMLDivElement);
const barFill = html.byId("fetch-bar-fill", HTMLDivElement);
const progressText = html.byId("fetch-progress-text", HTMLDivElement);

let syncRunning = false;
let syncStopping = false;
let samples: Sample[] = []; // bytes copied over time, for the speed (sliding window)
let savedEnabled = false; // the switch as saved on the server; a sync can only start when it is on

function setStatus(text: string): void {
	statusLine.textContent = text;
}

const megabytes = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);
const gigabytes = (bytes: number): string => (bytes / (1024 * 1024 * 1024)).toFixed(2);

async function loadSettings(): Promise<void> {
	try {
		const res = await fetch("/fetch/settings", { cache: "no-store" });
		const s: FetchSettingsView = await res.json();
		enabledInput.checked = s.enabled;
		urlInput.value = s.url;
		keyInput.value = s.key;
		dirInput.value = s.dir;
		// an empty Folder means the MPD music folder; a new install starts with the default folder filled in
		dirInput.placeholder = `Empty = MPD music folder (${s.musicDir}). Default for new installs: ${s.defaultDir}`;
		dirEffective.textContent = `Syncs into: ${s.effectiveDir}`;
		intervalInput.value = String(s.intervalMinutes);
		rsgainInput.checked = s.rsgain;
		maxStreamsInput.value = s.maxStreams ? String(s.maxStreams) : ""; // empty = automatic
		savedEnabled = s.enabled;
		updateRunButton();
	} catch (e) {
		setStatus(`Could not load the settings: ${e}`);
	}
}

// The eye button: the key is hidden (type=password) until it is pressed
keyToggle.addEventListener("click", () => {
	const show = keyInput.type == "password";
	keyInput.type = show ? "text" : "password";
	keyToggle.dataset["shown"] = show ? "1" : "";
	keyToggle.title = show ? "Hide key" : "Show key";
	keyToggle.setAttribute("aria-label", keyToggle.title);
	keyToggle.setAttribute("aria-pressed", String(show));
});
keyToggle.setAttribute("aria-label", keyToggle.title);

saveButton.addEventListener("click", async () => {
	const body = {
		enabled: enabledInput.checked,
		url: urlInput.value,
		key: keyInput.value,
		dir: dirInput.value,
		intervalMinutes: Number(intervalInput.value),
		rsgain: rsgainInput.checked,
		maxStreams: maxStreamsInput.value.trim() === "" ? 0 : Number(maxStreamsInput.value), // empty = automatic
	};
	const res = await fetch("/fetch/settings", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const data: SaveSettingsResult = await res.json();
	if (data.ok) { savedEnabled = data.settings.enabled; }
	updateRunButton();
	setStatus(data.ok ? "Saved." : `Not saved: ${data.error}`);
	if (data.ok) { loadSettings(); } // shows the effective folder
});

// One line per group of numbers, long names cut with an ellipsis (full text on hover)
function statusLineEl(text: string, className = "fetch-line"): HTMLDivElement {
	return html.node("div", {className, title: text}, text);
}

function countLines(p: FetchProgress): HTMLDivElement[] {
	return [
		statusLineEl(`Downloaded ${p.downloaded} · Already there ${p.alreadyThere} · Conflicts ${p.conflicts} · Failed ${p.failed}`),
		statusLineEl(`Copied ${megabytes(p.bytesDone)} MB of ${megabytes(p.bytesTotal)} MB · Library ${p.libraryFiles} files / ${gigabytes(p.librarySize)} GB`),
	];
}

// Streams and the measured ceiling of the link, while files are copied: "Streams 4 (up to 8) · Link 38.2 MB/s (network)"
function streamsLine(p: FetchProgress): HTMLDivElement[] {
	if (p.streams <= 0 && p.ceilingBytesPerSecond === null) { return []; }
	const parts: string[] = [];
	if (p.streams > 0) { parts.push(`Streams ${p.streams} (up to ${p.streamsMax})`); }
	if (p.ceilingBytesPerSecond !== null) {
		parts.push(`Link ${formatSpeed(p.ceilingBytesPerSecond)}${p.limit ? ` (${p.limit})` : ""}`);
	}
	return [statusLineEl(parts.join(" · "))];
}

// "Album/01.mp3" or "Album/01.mp3 and 3 more"
function copyingText(p: FetchProgress): string {
	const more = p.currentFiles.length - 1;
	return `Copying ${p.index} of ${p.total}: ${p.current}${more > 0 ? ` and ${more} more` : ""}`;
}

// The bar, speed and time left. Shown while a sync runs and kept after it ends (done / stopped / failed)
function renderBar(p: FetchProgress, speed: number | null): void {
	const result = p.result;
	const view = progressView({
		running: p.running,
		stopped: !p.running && !!result?.stopped,
		failed: !p.running && !!result && !result.ok,
		finished: !p.running && !!result && result.ok && !result.stopped,
		bytesDone: p.bytesDone,
		bytesTotal: p.bytesTotal,
		bytesUnknown: p.bytesUnknown,
		filesDone: p.downloaded + p.failed,
		filesTotal: p.total,
	}, speed);

	progressBox.hidden = view.state == "idle";
	bar.dataset["state"] = view.state;
	if (view.fraction === null) {
		bar.removeAttribute("aria-valuenow");
		barFill.style.width = "";
	} else {
		bar.setAttribute("aria-valuenow", String(Math.round(view.fraction * 100)));
		barFill.style.width = `${(view.fraction * 100).toFixed(1)}%`;
	}
	progressText.textContent = view.text;
}

// While a sync runs: what it is doing and the numbers. After it ends: only what happened.
// Nothing is shown on page load (see resumeIfRunning).
function renderProgress(p: FetchProgress): void {
	const lines: HTMLDivElement[] = [];

	if (p.running) {
		if (p.updatingLibrary) {
			lines.push(statusLineEl("Updating the library…"));
		} else if (p.phase == "tagging") {
			lines.push(statusLineEl("Tagging the new files…"));
		} else if (p.phase == "probing") {
			lines.push(statusLineEl("Measuring the connection…"));
		} else {
			lines.push(statusLineEl(p.stopping ? "Stopping after the current chunk…" : copyingText(p)));
		}
		lines.push(...countLines(p));
		lines.push(...streamsLine(p));
	} else if (p.result) {
		if (p.result.stopped) { lines.push(statusLineEl("Stopped by you. Copied files were kept.")); }
		if (p.reindexed) { lines.push(statusLineEl("Library updated.")); }
		if (p.downloaded > 0 || p.failed > 0 || p.conflicts > 0) { lines.push(...countLines(p)); }
		const shown = p.errors.slice(0, MAX_ERROR_LINES);
		for (const e of shown) { lines.push(statusLineEl(`Error: ${e}`, "fetch-line fetch-error")); }
		if (p.errors.length > shown.length) {
			lines.push(statusLineEl(`…and ${p.errors.length - shown.length} more errors`, "fetch-line fetch-error"));
		}
		if (!p.result.ok && p.result.error) { lines.push(statusLineEl(`Error: ${p.result.error}`, "fetch-line fetch-error")); }
	}

	resultBox.replaceChildren(...lines);
}

// The one button is "Sync now" when idle and "Stop" while a sync runs. Save is off during a sync.
// "Sync now" is off while app sync is switched off (as saved), and while a stop is being carried out.
function updateRunButton(): void {
	runButton.textContent = syncRunning ? "Stop" : "Sync now";
	runButton.disabled = syncStopping || (!syncRunning && !savedEnabled);
	saveButton.disabled = syncRunning;
}

function setRunning(running: boolean, stopping = false): void {
	syncRunning = running;
	syncStopping = running && stopping;
	updateRunButton();
}

let pollTimer: number | null = null;

async function pollProgress(): Promise<void> {
	try {
		const res = await fetch("/fetch/status", { cache: "no-store" });
		const p: FetchProgress = await res.json();
		renderProgress(p);
		if (p.running) { samples = addSample(samples, { t: Date.now(), bytes: p.bytesDone }); }
		renderBar(p, p.running ? speedOf(samples) : null);
		if (p.running) {
			setRunning(true, p.stopping);
			setStatus(p.updatingLibrary ? "Updating library..." : (p.stopping ? "Stopping..." : "Syncing..."));
			return;
		}
		if (pollTimer !== null) { clearInterval(pollTimer); }
		pollTimer = null;
		setRunning(false);
		setStatus(p.result?.stopped ? "Stopped" : (p.result?.ok ? "Sync finished" : "Sync failed"));
	} catch (e) {
		setStatus(`Could not read the sync progress: ${e}`);
	}
}

function startPolling(): void {
	if (pollTimer === null) { pollTimer = window.setInterval(pollProgress, 1000); }
	pollProgress();
}

runButton.addEventListener("click", async () => {
	if (syncRunning) {
		setRunning(true, true);
		setStatus("Stopping...");
		await fetch("/fetch/stop", { method: "POST", headers: { "Content-Type": "application/json" } });
		return;
	}

	resultBox.replaceChildren();
	samples = [];
	progressBox.hidden = true;
	const res = await fetch("/fetch/run", { method: "POST", headers: { "Content-Type": "application/json" } });
	const data: ActionResult = await res.json();
	if (!data.ok) {
		setStatus("Not started");
		resultBox.replaceChildren(statusLineEl(data.error, "fetch-line fetch-error"));
		return;
	}
	setStatus("Syncing...");
	setRunning(true);
	startPolling();
});

// A sync that was started before the page was reloaded keeps showing its progress;
// otherwise the panel stays empty until the user starts a sync
async function resumeIfRunning(): Promise<void> {
	const res = await fetch("/fetch/status", { cache: "no-store" });
	const p: FetchProgress = await res.json();
	if (p.running) { setRunning(true, p.stopping); startPolling(); }
}

updateRunButton();
loadSettings();
resumeIfRunning();
