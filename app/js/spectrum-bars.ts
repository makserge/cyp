// Written from SPEC-CYP.md and public standards (W3C Web Audio API, equal-tempered third-octave grid); no third-party code.
//
// The picture of the spectrum strip: third-octave band table, band levels taken from the FFT bins (dB), normalisation to
// 0..1, peak markers (hold, then accelerating fall), the LED layout and the canvas drawing, and the frequency label row.
// No dependencies, no AudioContext. update() and drawLeds() run once per drawn frame and allocate nothing: everything they
// need is made in the constructors / layoutLeds().

// ---------------------------------------------------------------------------------------------------------------------
// Band table

// Frequency of MIDI note C-1 (440 Hz * 2^(-69/12)): the root of the equal-tempered grid
const GRID_ROOT_HZ = 8.17579892;

export interface Band {
	freq: number; // nominal centre, Hz (rounded for display)
	freqLo: number; // lower edge, Hz
	freqHi: number; // upper edge, Hz
	binLo: number; // FFT bin at or below the lower edge
	ratioLo: number; // logarithmic position of the lower edge between binLo and binLo + 1, 0 <= r < 1
	binHi: number; // the same for the upper edge
	ratioHi: number;
}

// Band width setting of the preset to bands per octave: only 6 (third octaves) is used
export function bandsPerOctave(mode: number): number {
	if (mode === 6) { return 3; }
	throw new Error(`unsupported band mode ${mode}`);
}

// 4 significant digits, but a number never loses integer digits (10548 stays 10548)
function roundNominal(x: number): number {
	if (x >= 10000) { return Math.round(x); }
	return Number(x.toPrecision(4));
}

// Where an edge frequency lies in the FFT data: the bin at or below it and the log-frequency fraction towards the next one
function locate(f: number, spacing: number, lastBin: number): { bin: number; ratio: number } {
	const bin = Math.min(Math.floor(f / spacing), lastBin);
	const below = bin === 0 ? 1 : bin * spacing;
	const above = (bin + 1) * spacing;
	return { bin, ratio: Math.log2(f / below) / Math.log2(above / below) };
}

export function buildBands(rate: number, size: number, minFreq: number, maxFreq: number, perOctave: number): Band[] {
	const spacing = rate / size;
	const lastBin = size / 2 - 1;
	const half = 2 ** (1 / (2 * perOctave));
	const bands: Band[] = [];
	for (let k = 0; ; k++) {
		const centre = GRID_ROOT_HZ * 2 ** (k / perOctave);
		if (centre > maxFreq) { break; }
		const freq = roundNominal(centre);
		if (freq < minFreq) { continue; }
		bands.push({ freq, freqLo: roundNominal(centre / half), freqHi: roundNominal(centre * half), binLo: 0, ratioLo: 0, binHi: 0, ratioHi: 0 });
	}
	if (bands.length > 0) {
		const first = bands[0]!;
		const last = bands[bands.length - 1]!;
		if (first.freqLo < minFreq) { first.freqLo = minFreq; }
		if (last.freqHi > maxFreq) { last.freqHi = maxFreq; }
	}
	for (const band of bands) {
		const lo = locate(band.freqLo, spacing, lastBin);
		const hi = locate(band.freqHi, spacing, lastBin);
		band.binLo = lo.bin; band.ratioLo = lo.ratio;
		band.binHi = hi.bin; band.ratioHi = hi.ratio;
	}
	return bands;
}

// ---------------------------------------------------------------------------------------------------------------------
// Band levels and peaks

export interface PeakParams {
	holdFrames: number; // frames a peak stays before it falls (may be fractional)
	fall: number; // fraction of the full bar height gained in fall speed per frame, per frame
}

export function peakParams(fps: number, holdMs: number, gravity: number, nominalHeight: number): PeakParams {
	return { holdFrames: fps * holdMs / 1000, fall: gravity * 1000 / (fps * fps) / nominalHeight };
}

// Level of the interpolated edge value; a NaN (infinity minus infinity) counts as silence
function edgeLevel(db: Float32Array, bin: number, ratio: number): number {
	const here = db[bin]!;
	const v = bin < db.length - 1 ? here + (db[bin + 1]! - here) * ratio : here;
	return v !== v ? -Infinity : v;
}

export class Bars {
	readonly value: Float64Array; // this frame's level of every band, 0..1
	protected readonly peak: Float64Array; // peak marker, 0..1; 0 or below = none
	protected readonly hold: Float64Array; // frames until the marker starts to fall (negative while falling)

	constructor(readonly bands: readonly Band[]) {
		this.value = new Float64Array(bands.length);
		this.peak = new Float64Array(bands.length);
		this.hold = new Float64Array(bands.length);
	}

	reset(): void {
		this.value.fill(0);
		this.peak.fill(0);
		this.hold.fill(0);
	}

	// Peak marker height of band i (0 = none); for the drawing
	peakAt(i: number): number { return this.peak[i]!; }

	// One frame: db = level of every FFT bin
	update(db: Float32Array, minDb: number, maxDb: number, peaks: PeakParams): void {
		const bands = this.bands;
		const range = maxDb - minDb;
		for (let i = 0; i < bands.length; i++) {
			const band = bands[i]!;
			let level = edgeLevel(db, band.binLo, band.ratioLo);
			const top = edgeLevel(db, band.binHi, band.ratioHi);
			if (top > level) { level = top; }
			for (let j = band.binLo + 1; j < band.binHi; j++) {
				const inner = db[j]!;
				if (inner > level) { level = inner; }
			}
			let v = (level - minDb) / range;
			if (!(v > 0)) { v = 0; } else if (v > 1) { v = 1; }
			this.value[i] = v;

			let peak = this.peak[i]!;
			let hold = this.hold[i]!;
			if (peak > 0) {
				hold -= 1;
				if (hold < 0) { peak += hold * peaks.fall; }
			}
			if (v >= peak) { peak = v; hold = peaks.holdFrames; }
			this.peak[i] = peak;
			this.hold[i] = hold;
		}
	}

	// Nothing to draw: no bar and no peak marker
	get idle(): boolean {
		for (let i = 0; i < this.value.length; i++) {
			if (this.value[i]! > 0 || this.peak[i]! > 0) { return false; }
		}
		return true;
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// LED layout and drawing

const MAX_LEDS = 64;
const GAP_V_BASE = 6; // px between LEDs at pixel ratio 1
const MIN_GAP_H_SHARE = 0.125; // of the slot

export interface LedLayout {
	width: number; // canvas px
	height: number; // canvas px of the bar area (without the label row)
	ledCount: number;
	ledHeight: number;
	gapV: number;
	slot: number; // canvas px per band
	barWidth: number;
	posX: Float64Array; // left edge of every bar
	dash: number[]; // line dash that cuts a stroke into LEDs; made once
}

export function layoutLeds(width: number, height: number, barCount: number, mode: number, pixelRatio: number, lowResHiDpi: boolean, barSpace: number): LedLayout {
	bandsPerOctave(mode); // validation only
	const ratio = lowResHiDpi ? pixelRatio / 2 : pixelRatio;
	const gapV = Math.min(GAP_V_BASE * ratio, Math.max(2, Math.trunc(height / 90 + 0.1)));
	const full = height + gapV; // no gap below the lowest LED
	const ledCount = Math.max(1, Math.min(MAX_LEDS, Math.trunc(full / (2 * gapV))));
	const ledHeight = full / ledCount - gapV;
	const slot = width / barCount;
	const wanted = barSpace > 0 && barSpace < 1 ? barSpace * slot : barSpace; // below 1: share of the slot, above: pixels
	const gapH = Math.max(MIN_GAP_H_SHARE * slot, Math.min(slot - 1, wanted));
	const barWidth = slot - gapH;
	const posX = new Float64Array(barCount);
	for (let i = 0; i < barCount; i++) { posX[i] = i * slot + gapH / 2; }
	return { width, height, ledCount, ledHeight, gapV, slot, barWidth, posX, dash: [ledHeight, gapV] };
}

// Pixel height of a bar of the given level: whole LEDs only
export function barPixels(layout: LedLayout, level: number): number {
	const lit = Math.trunc(level * layout.ledCount);
	return lit > 0 ? lit * (layout.ledHeight + layout.gapV) - layout.gapV : 0;
}

const NO_DASH: number[] = [];

export function drawLeds(ctx: CanvasRenderingContext2D, layout: LedLayout, bars: Bars, style: CanvasGradient | string): void {
	const bottom = layout.height;
	ctx.clearRect(0, 0, layout.width, bottom);
	ctx.fillStyle = style;
	ctx.strokeStyle = style;
	ctx.lineWidth = layout.barWidth;
	ctx.setLineDash(layout.dash);
	ctx.lineDashOffset = 0;
	const count = bars.value.length;
	for (let i = 0; i < count; i++) {
		const h = barPixels(layout, bars.value[i]!);
		if (h > 0) {
			const x = layout.posX[i]! + layout.barWidth / 2;
			ctx.beginPath();
			ctx.moveTo(x, bottom);
			ctx.lineTo(x, bottom - h);
			ctx.stroke();
		}
		const peak = bars.peakAt(i);
		if (peak > 0) {
			const yp = barPixels(layout, peak);
			if (yp >= layout.gapV) { ctx.fillRect(layout.posX[i]!, bottom - yp, layout.barWidth, layout.ledHeight); }
		}
	}
	ctx.setLineDash(NO_DASH);
}

// ---------------------------------------------------------------------------------------------------------------------
// Frequency labels

const LABELS: ReadonlyArray<readonly [number, string]> = [
	[20, "20"], [50, "50"], [100, "100"], [200, "200"], [500, "500"], [1000, "1k"], [2000, "2k"], [5000, "5k"], [10000, "10k"],
];

// The band a frequency belongs to: lower edge in, upper edge out (except for the last band); -1 = none
export function labelBand(freq: number, bands: readonly Band[]): number {
	for (let i = 0; i < bands.length; i++) {
		const band = bands[i]!;
		if (freq >= band.freqLo && (freq < band.freqHi || (i === bands.length - 1 && freq === band.freqHi))) { return i; }
	}
	return -1;
}

export function drawScale(ctx: CanvasRenderingContext2D, layout: LedLayout, bands: readonly Band[], rowHeight: number, pixelRatio: number, font: string, color: string): void {
	ctx.clearRect(0, layout.height, layout.width, rowHeight);
	ctx.save();
	ctx.fillStyle = color;
	ctx.globalAlpha = 0.65;
	ctx.font = font;
	ctx.textAlign = "left";
	ctx.textBaseline = "alphabetic";
	const y = layout.height + rowHeight - Math.round(3 * pixelRatio);
	const space = Math.round(4 * pixelRatio);
	let previousRight = -Infinity;
	for (const [freq, text] of LABELS) {
		const i = labelBand(freq, bands);
		if (i < 0) { continue; }
		const w = ctx.measureText(text).width;
		const centre = (i + 0.5) * layout.slot;
		const left = Math.round(Math.min(Math.max(centre - w / 2, 0), layout.width - w));
		if (left < previousRight + space) { continue; }
		ctx.fillText(text, left, y);
		previousRight = left + w;
	}
	ctx.restore();
}
