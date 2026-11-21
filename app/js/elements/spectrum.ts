// The spectrum analyser strip below the player: 32 bars of LED segments with peak markers.
// All numbers come ready from the server (spectrum.ts, over spectrum-client.ts); this only paints them.
// Tap the strip to switch between the compact and the large view. The strip hides itself when the server
// has no MPD fifo output, and it asks for no frames while it is hidden or the tab is in the background.
import Component from "../component.js";
import * as html from "../html.js";
import { onSpectrumFrame, onSpectrumState, startSpectrum, wantSpectrumFrames } from "../spectrum-client.js";
import type { SpectrumFrame, SpectrumState } from "../../../spectrum-frame.js";
import { layoutSegments, mapLevel } from "../spectrum-layout.js";


const STORAGE_KEY = "cyp-spectrum-large";
const LABELS: [number, string][] = [[50, "50"], [100, "100"], [200, "200"], [500, "500"], [1000, "1k"], [2000, "2k"], [5000, "5k"], [10000, "10k"]];

function readLarge(): boolean {
	try { return localStorage.getItem(STORAGE_KEY) == "1"; } catch (e) { return false; }
}

class Spectrum extends Component {
	protected canvas = html.node("canvas", {}, "", this);
	protected frame: SpectrumFrame | null = null;
	protected available = false;
	protected painting = false;

	override connectedCallback() {
		super.connectedCallback();
		this.hidden = true;
		this.dataset["large"] = readLarge() ? "1" : "";
		this.addEventListener("click", () => this.toggleLarge());
		new ResizeObserver(() => this.paintSoon()).observe(this);
		document.addEventListener("visibilitychange", () => this.updateWanted());
	}

	protected override onAppLoad() {
		onSpectrumState(state => this.onState(state));
		onSpectrumFrame(frame => { this.frame = frame; this.paintSoon(); });
		startSpectrum();
	}

	protected onState(state: SpectrumState) {
		this.available = state.available;
		this.hidden = !state.available;
		// switched off: no canvas at all (and no frames, no WebSocket: spectrum-client.ts)
		if (state.settings.enabled === false) {
			this.frame = null;
			this.canvas.remove();
		} else if (!this.canvas.isConnected) {
			this.appendChild(this.canvas);
		}
		this.updateWanted();
		this.paintSoon();
	}

	protected updateWanted() {
		wantSpectrumFrames(this.available && document.visibilityState == "visible");
	}

	protected toggleLarge() {
		const large = this.dataset["large"] != "1";
		this.dataset["large"] = large ? "1" : "";
		try { localStorage.setItem(STORAGE_KEY, large ? "1" : "0"); } catch (e) { /* no storage: not remembered */ }
		this.paintSoon();
	}

	protected paintSoon() {
		if (this.painting || this.hidden) { return; }
		this.painting = true;
		requestAnimationFrame(() => { this.painting = false; this.paint(); });
	}

	protected paint() {
		const { canvas } = this;
		const dpr = window.devicePixelRatio || 1;
		// the size of the canvas box itself (the host has padding): the bitmap then maps 1:1 to the screen pixels
		const width = Math.round(canvas.clientWidth * dpr);
		const height = Math.round(canvas.clientHeight * dpr);
		if (width == 0 || height == 0) { return; }
		if (canvas.width != width || canvas.height != height) { canvas.width = width; canvas.height = height; }
		const ctx = canvas.getContext("2d");
		if (!ctx) { return; }
		ctx.clearRect(0, 0, width, height);

		const large = this.dataset["large"] == "1";
		const labelHeight = large ? Math.round(14 * dpr) : 0;
		const top = Math.round(2 * dpr);
		const area = height - labelHeight - top;
		const frame = this.frame;
		const bands = frame ? frame.heights.length : 32;
		const segments = frame ? frame.segments : 16;
		const gap = Math.max(1, Math.round(dpr));
		const barWidth = Math.max(1, (width - gap * (bands - 1)) / bands);
		// a low strip cannot hold all segments with gaps: the gap goes, then rows are merged, so the stack stays inside the box
		const layout = layoutSegments(area, segments, gap);
		const { rows, segHeight } = layout;
		const style = getComputedStyle(this);
		const dim = style.getPropertyValue("--spectrum-off").trim() || "rgba(128,128,128,0.2)";

		for (let b = 0; b < bands; b++) {
			const x = b * (barWidth + gap);
			const lit = mapLevel(frame ? (frame.heights[b] ?? 0) : 0, segments, rows);
			const peak = mapLevel(frame ? (frame.peaks[b] ?? 0) : 0, segments, rows);
			for (let s = 1; s <= rows; s++) {
				const y = top + area - s * segHeight - (s - 1) * layout.gap;
				const on = s <= lit || s == peak;
				ctx.fillStyle = on ? this.colorOf(s / rows, s == peak && s > lit) : dim;
				ctx.fillRect(x, y, barWidth, Math.max(1, segHeight));
			}
		}

		if (large) {
			ctx.fillStyle = style.color;
			ctx.globalAlpha = 0.7;
			ctx.font = `${Math.round(10 * dpr)}px sans-serif`;
			ctx.textAlign = "center";
			for (const [freq, label] of LABELS) {
				const index = bands * Math.log(freq / 20) / Math.log(1000);
				ctx.fillText(label, index * (barWidth + gap) - gap / 2, height - Math.round(3 * dpr));
			}
			ctx.globalAlpha = 1;
		}
	}

	// green, then yellow, then red towards the top; the peak marker is white
	protected colorOf(position: number, isPeak: boolean): string {
		if (isPeak) { return "#ffffff"; }
		if (position > 0.85) { return "#ff3b30"; }
		if (position > 0.65) { return "#ffcc00"; }
		return "#34c759";
	}
}

customElements.define("cyp-spectrum", Spectrum);
