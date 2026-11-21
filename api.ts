// Shapes of the JSON exchanged between the page (app/) and the server (index.ts, fetcher.ts).
// Both sides import these types, so a change on one side that the other does not follow fails to compile.
// The page reads the server's JSON as these types without a runtime check: the server is ours, and it is
// the device app's answers (checked in fetcher.ts) that come from outside.


import type { EqSettings } from "./eq-math.js";
import type { SpectrumSettings } from "./spectrum-frame.js";


// Saved settings of the app sync (fetch.json)
export interface FetchSettings {
	enabled: boolean;
	url: string;
	key: string;
	dir: string;
	intervalMinutes: number;
	rsgain: boolean;
}

// GET /fetch/settings: the saved settings plus what the server resolved from them
export interface FetchSettingsView extends FetchSettings {
	effectiveDir: string;
	musicDir: string;
	defaultDir: string; // used when "dir" is empty
}

// POST /fetch/settings
export type SaveSettingsResult =
	| { ok: true; settings: FetchSettings }
	| { ok: false; error: string };

// POST /fetch/run and /fetch/stop
export type ActionResult =
	| { ok: true }
	| { ok: false; error: string };

export interface SyncResult {
	ok: boolean;
	downloaded: number;
	alreadyThere: number;
	conflicts: number;
	failed: number;
	reindexed: boolean;
	stopped: boolean;
	errors: string[];
	error?: string;
}

// GET /fetch/status: what the settings page shows while a sync runs
export interface FetchProgress {
	running: boolean;
	stopping: boolean;
	current: string;
	index: number;
	total: number;
	bytesDone: number;
	bytesTotal: number; // of the files to copy, from the sizes in the device's file list
	bytesUnknown: boolean; // some files have no size in the list: bytesTotal is then too small, no estimate is possible
	downloaded: number;
	alreadyThere: number;
	conflicts: number;
	failed: number;
	libraryFiles: number;
	librarySize: number;
	reindexed: boolean;
	updatingLibrary: boolean;
	errors: string[];
	result: SyncResult | null;
}

// GET /library/status: the one MPD library update shared by "Refresh content" and the app sync
export interface LibraryStatus {
	updating: boolean;
	source: "refresh" | "sync" | null;
	ok: boolean | null;
	error: string;
}

// POST /refresh
export type RefreshResult =
	| { ok: true }
	| { ok: false; error: string };


// GET /eq, POST /eq, POST /eq/reset: the ALSA equaliser (eq.ts)
export interface EqView {
	available: boolean; // amixer and the alsaequal plugin work
	message: string; // why not, or why the last settings could not be applied
	applied: boolean; // the settings of this answer were sent to ALSA
	device: string;
	settings: EqSettings;
	presets: Record<string, readonly number[]>;
	neutralPercent: number; // percent of a flat band (67 = +0.24 dB: amixer takes whole percents)
	pluginMinDb: number; // gain range of the plugin (caps Eq10X2: -48 .. +24 dB)
	pluginMaxDb: number;
	balanceMaxDb: number; // attenuation of the far channel at balance +-100
	clipRiskDb: number; // a band plus the preamp above this is a clipping risk
}

export type EqResult =
	| { ok: true; view: EqView }
	| { ok: false; error: string };

// GET /spectrum/settings, POST /spectrum/settings (spectrum.ts)
export interface SpectrumView {
	settings: SpectrumSettings;
	fifoPath: string;
	available: boolean; // the MPD fifo output exists
	message: string;
}

export type SpectrumResult =
	| { ok: true; view: SpectrumView }
	| { ok: false; error: string };
