// Pure maths and validation of the ALSA equaliser (alsaequal), shared by the server (eq.ts) and the page.
// Nothing here touches the system, so it can be tested with plain node (test/eq-math.test.ts).

// The 10 bands of the alsaequal plugin. "control" is the exact mixer control name of alsaequal
// (amixer -D equal scontrols); the server only ever passes names from this fixed list to amixer.
export interface Band {
	control: string;
	label: string;
}

export const BANDS: readonly Band[] = [
	{ control: "00. 31 Hz", label: "31" },
	{ control: "01. 63 Hz", label: "63" },
	{ control: "02. 125 Hz", label: "125" },
	{ control: "03. 250 Hz", label: "250" },
	{ control: "04. 500 Hz", label: "500" },
	{ control: "05. 1 kHz", label: "1k" },
	{ control: "06. 2 kHz", label: "2k" },
	{ control: "07. 4 kHz", label: "4k" },
	{ control: "08. 8 kHz", label: "8k" },
	{ control: "09. 16 kHz", label: "16k" },
];

export const DB_LIMIT = 12; // bands and preamp: -12 .. +12 dB
export const BALANCE_LIMIT = 100; // -100 (left only) .. +100 (right only)

// alsaequal takes 0..100 % per band and channel. It is the LADSPA plugin "caps Eq10X2", whose gain range is
// -48 .. +24 dB (read from its descriptor on the owner's board), and the percent maps LINEARLY onto it:
// 0 % = -48 dB, 100 % = +24 dB, 1 % = 0.72 dB, 0 dB = 66.67 % (so a flat band is 67 %, which is +0.24 dB: whole
// percents are all amixer takes). The page's bands and preamp stay at -12 .. +12 dB, the plugin has room above and below.
// All the dB maths is done exactly, per channel, and only the final value is rounded to a percent.
// Another plugin or version: set EQ_ZERO_PERCENT (percent that is 0 dB) and EQ_PERCENT_PER_DB (percent per dB).
export const PLUGIN_MIN_DB = -48;
export const PLUGIN_MAX_DB = 24;
export const CLIP_RISK_DB = 12; // a band plus the preamp above this is shown as a clipping risk on the page
export const BALANCE_MAX_DB = 48; // balance +-100 = the far channel is attenuated by this much (practically off)

export interface EqScale {
	zeroPercent: number; // the percent that means 0 dB
	percentPerDb: number; // percent per dB
}

export const DEFAULT_SCALE: EqScale = { zeroPercent: (-PLUGIN_MIN_DB / (PLUGIN_MAX_DB - PLUGIN_MIN_DB)) * 100, percentPerDb: 100 / (PLUGIN_MAX_DB - PLUGIN_MIN_DB) };
export const NEUTRAL_PERCENT = Math.round(DEFAULT_SCALE.zeroPercent); // 67

// Reads EQ_ZERO_PERCENT (0..100) and EQ_PERCENT_PER_DB (> 0, at most 100); a missing or invalid value keeps the default
export function scaleFromEnv(env: Readonly<Record<string, string | undefined>>): EqScale {
	const number = (name: string): number | null => {
		const text = (env[name] ?? "").trim();
		if (!/^\d+(\.\d+)?$/.test(text)) { return null; }
		return Number(text);
	};
	const zero = number("EQ_ZERO_PERCENT");
	const perDb = number("EQ_PERCENT_PER_DB");
	return {
		zeroPercent: zero !== null && zero <= 100 ? zero : DEFAULT_SCALE.zeroPercent,
		percentPerDb: perDb !== null && perDb > 0 && perDb <= 100 ? perDb : DEFAULT_SCALE.percentPerDb,
	};
}

// the dB range of the plugin for a scale (default -48 .. +24)
export function pluginRangeDb(scale: EqScale = DEFAULT_SCALE): [number, number] {
	return [-scale.zeroPercent / scale.percentPerDb, (100 - scale.zeroPercent) / scale.percentPerDb];
}

export interface EqSettings {
	enabled: boolean;
	preamp: number; // dB
	balance: number; // -100 .. 100
	bands: number[]; // dB per band, same order as BANDS
}

export const PRESETS: Readonly<Record<string, readonly number[]>> = {
	"Flat": [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
	"Bass boost": [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
	"Treble boost": [0, 0, 0, 0, 0, 1, 2, 4, 5, 6],
	"Vocal": [-2, -2, -1, 1, 3, 4, 3, 1, 0, -1],
	"Rock": [4, 3, 2, 0, -1, -1, 1, 3, 4, 4],
	"Pop": [-1, 1, 3, 4, 3, 0, -1, -1, 1, 2],
	"Jazz": [3, 2, 1, 2, -2, -2, 0, 1, 2, 3],
	"Classical": [0, 0, 0, 0, 0, 0, -3, -3, -3, -4],
	"Loudness": [5, 4, 1, 0, -2, 2, 1, 1, 4, 5],
};

export function flatSettings(): EqSettings {
	return { enabled: false, preamp: 0, balance: 0, bands: BANDS.map(() => 0) };
}

export function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

// dB to alsaequal percent (0..100), a whole number; beyond the range of the plugin it stops at 0 or 100
export function dbToPercent(db: number, scale: EqScale = DEFAULT_SCALE): number {
	return Math.round(clamp(scale.zeroPercent + db * scale.percentPerDb, 0, 100));
}

// the dB that a percent of the plugin stands for
export function percentToDb(percent: number, scale: EqScale = DEFAULT_SCALE): number {
	return (percent - scale.zeroPercent) / scale.percentPerDb;
}

// A band (plus the preamp) that is boosted above CLIP_RISK_DB: the page warns about it
export function clippingRisk(s: Pick<EqSettings, "preamp" | "bands">): boolean {
	return s.bands.some(b => b + s.preamp > CLIP_RISK_DB);
}

function checkNumber(name: string, value: unknown, min: number, max: number): number {
	if (typeof value != "number" || !Number.isFinite(value)) { throw new Error(`${name} must be a number`); }
	if (value < min || value > max) { throw new Error(`${name} must be between ${min} and ${max}`); }
	return value;
}

// Strict validation of what the page (or anybody on the LAN) posts. Throws an Error with a message for the page.
// Missing fields keep the values of `base`; unknown fields are an error.
export function validateEq(input: unknown, base: EqSettings = flatSettings()): EqSettings {
	if (typeof input != "object" || input === null || Array.isArray(input)) { throw new Error("the settings must be an object"); }
	const known = ["enabled", "preamp", "balance", "bands"];
	for (const key of Object.keys(input)) {
		if (!known.includes(key)) { throw new Error(`unknown setting: ${key.slice(0, 40)}`); }
	}
	const data = input as Record<string, unknown>;
	const result: EqSettings = { ...base, bands: [...base.bands] };

	if (data["enabled"] !== undefined) {
		if (typeof data["enabled"] != "boolean") { throw new Error("enabled must be true or false"); }
		result.enabled = data["enabled"];
	}
	if (data["preamp"] !== undefined) { result.preamp = checkNumber("preamp", data["preamp"], -DB_LIMIT, DB_LIMIT); }
	if (data["balance"] !== undefined) { result.balance = Math.round(checkNumber("balance", data["balance"], -BALANCE_LIMIT, BALANCE_LIMIT)); }
	if (data["bands"] !== undefined) {
		const bands = data["bands"];
		if (!Array.isArray(bands) || bands.length != BANDS.length) { throw new Error(`bands must be a list of ${BANDS.length} numbers`); }
		result.bands = bands.map((value, i) => checkNumber(`band ${i + 1}`, value, -DB_LIMIT, DB_LIMIT));
	}
	return result;
}

export interface ChannelValue {
	control: string; // from BANDS, never from user input
	left: number; // percent 0..100
	right: number;
}

// What to set on every band. A disabled equaliser is flat (bypass: every band neutral, no balance).
// The preamp has no real counterpart in alsaequal: it is a dB shift of all bands (limited by the plugin's range, -48..+24 dB,
// so with the user range of -12..+12 dB for bands and preamp nothing is cut off).
// The balance is a level difference per channel, in dB, computed before the conversion to percent: the far channel is
// attenuated by BALANCE_MAX_DB * |balance| / 100 on every band, the near one is unchanged. Positive = more right.
export function bandValues(s: EqSettings, scale: EqScale = DEFAULT_SCALE): ChannelValue[] {
	const [min, max] = pluginRangeDb(scale);
	const attenuation = BALANCE_MAX_DB * Math.abs(s.balance) / BALANCE_LIMIT;
	return BANDS.map((band, i) => {
		if (!s.enabled) { const flat = dbToPercent(0, scale); return { control: band.control, left: flat, right: flat }; }
		const db = (s.bands[i] ?? 0) + s.preamp;
		const left = clamp(db - (s.balance > 0 ? attenuation : 0), min, max);
		const right = clamp(db - (s.balance < 0 ? attenuation : 0), min, max);
		return { control: band.control, left: dbToPercent(left, scale), right: dbToPercent(right, scale) };
	});
}

// Name of the preset whose bands equal these, or "" (the preamp and balance do not matter)
export function presetName(bands: readonly number[]): string {
	for (const [name, values] of Object.entries(PRESETS)) {
		if (values.length == bands.length && values.every((v, i) => v === bands[i])) { return name; }
	}
	return "";
}
