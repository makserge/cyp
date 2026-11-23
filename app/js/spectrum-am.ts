// The spectrum analyser in the page: the server's raw audio chunks (spectrum-client.ts) are analysed in plain JavaScript
// (spectrum-dsp.ts: window, FFT, smoothing, dB, the same maths as a Web Audio AnalyserNode) and drawn as LED bars on a
// canvas (spectrum-bars.ts). CYP plays through MPD on the server, so the browser has no sound of its own; this only builds
// the picture.
//
//   chunk -> Playout (start time on the page clock) -> PlayoutFeed (queue, delivers what is "audible" each frame)
//         -> SpectrumAnalyser (ring of the latest samples, FFT) -> Bars (band values, peaks) -> canvas
//
// There is NO AudioContext: a browser keeps one suspended until the user has tapped the page, and this strip must run
// without a tap. Nothing here needs a user gesture. (The class and file name AmView / spectrum-am.ts are historical.)
//
// Cost control (the page may run on a small box): nothing runs unless the strip is on screen, the tab is visible and audio
// chunks arrive. The loop is requestAnimationFrame limited to the preset's frame rate; it puts itself to sleep when every bar
// and peak is down and nothing is queued, and push() wakes it. A frame allocates nothing.
import type { PcmFrame } from "../../spectrum-frame.js";
import { HIFI_GRADIENT, SPECTRUM_OPTIONS } from "./spectrum-preset.js";
import { Bars, bandsPerOctave, buildBands, drawLeds, drawScale, layoutLeds, peakParams } from "./spectrum-bars.js";
import type { LedLayout, PeakParams } from "./spectrum-bars.js";
import { PlayoutFeed, Playout } from "./spectrum-playout.js";
import { SpectrumAnalyser } from "./spectrum-dsp.js";

const GRAVITY = 3.8; // the peak markers' fall: gravity in bar heights per second per second
const SCALE_ROW = 14; // css px of the frequency labels along the bottom of the strip (taken from the bar area: the strip keeps its height)
const SCALE_FONT = 10.5; // css px
const SLEEP_AFTER_MS = 500; // no chunk for this long and every bar down: the loop stops

export function amSupported(): boolean {
	return typeof requestAnimationFrame == "function" && typeof HTMLCanvasElement != "undefined";
}

// A number the preset must have
function need(value: number | undefined, name: string): number {
	if (value === undefined) { throw new Error(`the spectrum preset has no ${name}`); }
	return value;
}

export class AmView {
	readonly analyser: SpectrumAnalyser;
	readonly playout = new Playout();
	readonly feed: PlayoutFeed;
	protected bars: Bars;
	protected canvas = document.createElement("canvas");
	protected ctx: CanvasRenderingContext2D;
	protected layout: LedLayout | null = null;
	protected gradient: CanvasGradient | null = null;
	protected scaleRow = 0; // canvas px of the label row at the bottom (0 = the strip is too low for it)
	protected pixelRatio = 1;
	protected peaks: PeakParams;
	protected observer: ResizeObserver | null = null;
	protected onResize = () => { this.resize(); };
	protected shown = false; // the strip is on screen and the tab is visible: chunks are taken and drawn
	protected disposed = false;
	protected runId = 0; // requestAnimationFrame handle of the loop; 0 = not running
	protected lastDraw = 0;
	protected lastPush = 0; // performance.now() of the last chunk
	protected rate: number;
	protected readonly interval: number;
	protected readonly minDb = need(SPECTRUM_OPTIONS.floorDb, "floorDb");
	protected readonly maxDb = need(SPECTRUM_OPTIONS.ceilingDb, "ceilingDb");
	protected readonly fps = need(SPECTRUM_OPTIONS.frameRate, "frameRate");
	protected readonly mode = need(SPECTRUM_OPTIONS.bandMode, "bandMode");
	chunks = 0; // chunks taken (for diagnostics)

	// host: the element that gets the canvas
	constructor(protected host: HTMLElement) {
		const ctx = this.canvas.getContext("2d");
		if (!ctx) { throw new Error("canvas is not available"); }
		this.ctx = ctx;
		this.canvas.style.maxWidth = "100%";
		this.analyser = new SpectrumAnalyser(need(SPECTRUM_OPTIONS.windowSize, "windowSize"), need(SPECTRUM_OPTIONS.smoothingTau, "smoothingTau"));
		this.rate = 44100; // what the server sends; a chunk with another rate changes it
		this.feed = new PlayoutFeed(this.analyser, this.rate);
		this.bars = new Bars(this.makeBands());
		this.peaks = peakParams(this.fps, need(SPECTRUM_OPTIONS.peakHoldMs, "peakHoldMs"), GRAVITY, 1);
		// 975 instead of 1000: a little tolerance so that 30 fps on a 60 Hz display is every second frame
		this.interval = 975 / this.fps;
		host.appendChild(this.canvas);
		if (typeof ResizeObserver != "undefined") {
			this.observer = new ResizeObserver(this.onResize);
			this.observer.observe(host);
		} else {
			window.addEventListener("resize", this.onResize);
		}
		this.mark();
		this.resize();
	}

	protected makeBands() {
		return buildBands(this.rate, this.analyser.size, need(SPECTRUM_OPTIONS.lowestHz, "lowestHz"), need(SPECTRUM_OPTIONS.highestHz, "highestHz"), bandsPerOctave(this.mode));
	}

	protected mark(): void {
		this.host.dataset["state"] = this.shown ? "running" : "idle";
	}

	// The canvas follows the size of its box (device pixels); the LED layout and the gradient follow the canvas
	protected resize(): void {
		if (this.disposed) { return; }
		const pixelRatio = window.devicePixelRatio / (SPECTRUM_OPTIONS.halfResolution ? 2 : 1);
		const width = Math.round(this.host.clientWidth * pixelRatio);
		const height = Math.round(this.host.clientHeight * pixelRatio);
		if (width < 2 || height < 2) { this.layout = null; return; } // not laid out (hidden)
		if (this.layout && this.canvas.width == width && this.canvas.height == height) { return; }
		this.canvas.width = width;
		this.canvas.height = height;
		this.pixelRatio = pixelRatio;
		// the label row takes its share off the bottom; the LED bars use the rest (not on a strip too low for both)
		this.scaleRow = height >= SCALE_ROW * 4 * pixelRatio ? Math.round(SCALE_ROW * pixelRatio) : 0;
		const barHeight = height - this.scaleRow;
		const lowResHiDpi = window.devicePixelRatio > 1 && window.screen.height <= 540;
		this.layout = layoutLeds(width, barHeight, this.bars.bands.length, this.mode, pixelRatio, lowResHiDpi, need(SPECTRUM_OPTIONS.barGapShare, "barGapShare"));
		this.peaks = peakParams(this.fps, need(SPECTRUM_OPTIONS.peakHoldMs, "peakHoldMs"), GRAVITY, barHeight / pixelRatio);
		// the preset's gradient, top to bottom over the bar area: hard colour steps like an LED strip
		const grad = this.ctx.createLinearGradient(0, 0, 0, barHeight);
		const stops = HIFI_GRADIENT.colorStops;
		stops.forEach((stop, i) => {
			if (typeof stop == "string") { grad.addColorStop(stops.length > 1 ? i / (stops.length - 1) : 0, stop); } else { grad.addColorStop(stop.pos ?? 0, stop.color); }
		});
		this.gradient = grad;
		this.drawScale();
		if (this.runId == 0) { drawLeds(this.ctx, this.layout, this.bars, grad); } // keeps a sleeping strip correct (blank)
	}

	// The frequency labels: static, so only a resize (a new canvas size clears the bitmap) or a new band table draws them
	protected drawScale(): void {
		if (!this.layout || this.scaleRow == 0) { return; }
		const style = getComputedStyle(this.host);
		const px = Math.round(SCALE_FONT * this.pixelRatio * 10) / 10;
		drawScale(this.ctx, this.layout, this.bars.bands, this.scaleRow, this.pixelRatio, `${px}px ${style.fontFamily || "sans-serif"}`, style.color || "#ddd");
	}

	get running(): boolean { return !this.disposed && this.shown; }

	// The strip is on screen and the tab visible (true), or not (false: the loop stops and everything queued or smoothed is
	// forgotten, so a hidden page costs nothing)
	show(shown: boolean): void {
		if (this.disposed || shown == this.shown) { return; }
		this.shown = shown;
		this.mark();
		if (!shown) { this.stopLoop(); this.flush(); }
	}

	// Forgets the audio, the timeline and the bars; the canvas is cleared
	flush(): void {
		this.feed.reset();
		this.playout.reset();
		this.analyser.reset();
		this.bars.reset();
		if (this.layout) { this.ctx.clearRect(0, 0, this.layout.width, this.layout.height); }
	}

	protected stopLoop(): void {
		if (this.runId != 0) { cancelAnimationFrame(this.runId); this.runId = 0; }
	}

	protected startLoop(): void {
		if (this.runId == 0 && this.shown && !this.disposed) { this.lastDraw = 0; this.runId = requestAnimationFrame(this.frame); }
	}

	// One chunk from the server
	push(frame: PcmFrame): void {
		if (!this.shown || this.disposed) { return; }
		const frames = Math.floor(frame.samples.length / frame.channels);
		if (frames == 0) { return; }
		if (frame.rate != this.rate) { this.setRate(frame.rate); }
		const now = performance.now();
		const placed = this.playout.place(now / 1000, frames / frame.rate, frame.seq);
		if (placed.flush) { this.feed.dropQueued(); }
		this.feed.add(placed.at, frame.samples, frame.channels);
		this.lastPush = now;
		this.chunks++;
		this.startLoop();
	}

	// The sample rate of the stream is not the one the band table was made for
	protected setRate(rate: number): void {
		this.rate = rate;
		this.flush();
		this.feed.rate = rate;
		this.bars = new Bars(this.makeBands());
		this.drawScale();
	}

	protected frame = (): void => {
		this.runId = 0;
		if (!this.shown || this.disposed) { return; }
		this.runId = requestAnimationFrame(this.frame);
		const now = performance.now();
		const since = now - this.lastDraw;
		if (since < this.interval) { return; } // frame rate control
		this.lastDraw = now - (this.lastDraw ? since % this.interval : 0);
		this.feed.advance(now / 1000);
		this.analyser.analyse();
		this.bars.update(this.analyser.db, this.minDb, this.maxDb, this.peaks);
		if (this.layout && this.gradient) { drawLeds(this.ctx, this.layout, this.bars, this.gradient); }
		if (this.bars.idle && this.feed.queued == 0 && now - this.lastPush > SLEEP_AFTER_MS) { this.stopLoop(); } // nothing to show: sleep until the next chunk
	};

	// What is drawn now (for the diagnostics of the page): the level of every bar, 0..1
	levels(): number[] {
		return Array.from(this.bars.value);
	}

	dispose(): void {
		if (this.disposed) { return; }
		this.stopLoop();
		this.flush();
		this.disposed = true;
		this.observer?.disconnect();
		window.removeEventListener("resize", this.onResize);
		this.canvas.remove();
	}
}
