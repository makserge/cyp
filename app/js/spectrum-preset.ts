// THE spectrum analyser look: one fixed preset, no user options, no stored settings. The numbers of the picture and its
// analysis are in this file (a classic old hi-fi analyser) and nowhere else; the only other numbers are the timing constants
// of the jitter buffer (spectrum-playout.ts) and the peak gravity (spectrum-am.ts).
//   log-scale 1/3 octave bands, 20 Hz to 16 kHz, no weighting, smoothing 0.7, -85 .. -25 dB, LED segmented bars,
//   peak markers held 500 ms and then falling, green / yellow / red hard colour steps, no mirror, no radial.

// One colour of the vertical gradient: pos is the distance from the top of the bar area (0 = top, 1 = bottom)
export interface ColorStop { color: string; pos: number }
export interface Gradient { colorStops: ColorStop[] }

export interface SpectrumOptions {
	bandMode: number; // band width: 6 = third-octave bands (see spectrum-bars.ts bandsPerOctave)
	lowestHz: number; // Hz: the lowest band centre; the lowest band edge is clamped to it
	highestHz: number; // Hz: no band centre above it; the highest band edge is clamped to it
	smoothingTau: number; // time constant of the smoothing over time (Web Audio smoothingTimeConstant), per analysis
	floorDb: number; // level at the bottom of the bars
	ceilingDb: number; // level at the top of the bars
	windowSize: number; // analyser window in samples (power of two)
	frameRate: number; // frames a second the strip is drawn at
	halfResolution: boolean; // true = half resolution canvas
	barGapShare: number; // 0..1: share of a band's slot that stays empty between two bars
	peakHoldMs: number; // ms a peak marker stays before it falls
}

export const GRADIENT_NAME = "hifi";

// Hard colour steps like an LED strip: top 15 % red, up to 35 % yellow, green below.
export const HIFI_GRADIENT: Gradient = {
	colorStops: [
		{ color: "#ff3b30", pos: 0 },
		{ color: "#ff3b30", pos: 0.15 },
		{ color: "#ffcc00", pos: 0.15 },
		{ color: "#ffcc00", pos: 0.35 },
		{ color: "#34c759", pos: 0.35 },
		{ color: "#34c759", pos: 1 },
	],
};

export const SPECTRUM_OPTIONS: Readonly<SpectrumOptions> = {
	bandMode: 6,
	lowestHz: 20,
	highestHz: 16000,
	smoothingTau: 0.7,
	floorDb: -85,
	ceilingDb: -25,
	windowSize: 4096, // 10.8 Hz per bin at 44.1 kHz: the lowest bands, 20 to 40 Hz, are narrower than 3 bins and overlap a little (8192 would double the cost)
	frameRate: 30,
	halfResolution: false,
	barGapShare: 0.25,
	peakHoldMs: 500,
};
