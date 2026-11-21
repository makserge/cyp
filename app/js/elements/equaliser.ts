// The "EQ" page: the ALSA equaliser (10 bands, preamp, balance, presets, on/off; server: eq.ts)
// and the settings of the spectrum analyser (server: spectrum.ts, shown in spectrum.ts).
// Every change is sent to the server, which validates, saves and applies it; the page then shows what the server answered.
import Component from "../component.js";
import * as html from "../html.js";
import { BANDS, clippingRisk, presetName } from "../../../eq-math.js";
import type { EqSettings } from "../../../eq-math.js";
import { SPECTRUM_LIMITS } from "../../../spectrum-frame.js";
import type { SpectrumSettings } from "../../../spectrum-frame.js";
import { onSpectrumState, pokeSpectrum, startSpectrum } from "../spectrum-client.js";
import type { EqResult, EqView, SpectrumResult } from "../../../api.js";


const SEND_DELAY_MS = 150;
const CUSTOM = "custom";
const FIFO_HINT = `audio_output {
    type   "fifo"
    name   "spectrum"
    path   "/run/mpd/spectrum.fifo"
    format "44100:16:2"
}`;

async function postJson<T>(url: string, body: unknown): Promise<T> {
	const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
	return await res.json() as T;
}

// A slider with a label that shows its value; calls onInput when it moves
interface Slider {
	input: HTMLInputElement;
	set(value: number): void;
}

function slider(input: HTMLInputElement, output: HTMLElement | null, format: (v: number) => string, onInput: (v: number) => void): Slider {
	const show = () => { if (output) { output.textContent = format(Number(input.value)); } };
	input.addEventListener("input", () => { show(); onInput(Number(input.value)); });
	return { input, set(value) { input.value = String(value); show(); } };
}

const signed = (v: number, unit: string): string => `${v > 0 ? "+" : ""}${v}${unit}`;

class Equaliser extends Component {
	protected enabled = html.query(this, ".eq-enabled", HTMLInputElement);
	protected preset = html.query(this, ".eq-preset", HTMLSelectElement);
	protected reset = html.query(this, ".eq-reset", HTMLButtonElement);
	protected message = html.query(this, ".eq-message", HTMLElement);
	protected bandsBox = html.query(this, ".eq-bands", HTMLElement);
	protected view: EqView | null = null;
	protected bandSliders: Slider[] = [];
	protected preamp!: Slider;
	protected balance!: Slider;
	protected sendTimer: number | null = null;
	protected pending: Partial<EqSettings> = {};
	protected requestId = 0; // number of the newest request: older answers are ignored
	protected pointerDown = false; // a slider is held: the server's answer must not move it
	protected waiting: EqResult | null = null; // the newest answer that came while a slider was held

	protected spectrumControls: Record<string, HTMLInputElement | HTMLSelectElement> = {};
	protected spectrumSliders: Record<string, Slider> = {};
	protected spectrumEnabled!: HTMLInputElement;
	protected spectrumTimer: number | null = null;
	protected spectrumPending: Partial<SpectrumSettings> = {};

	override connectedCallback() {
		super.connectedCallback();
		this.buildEq();
		this.buildSpectrum();
		this.addEventListener("pointerdown", e => {
			if (e.target instanceof HTMLInputElement && e.target.type == "range") { this.pointerDown = true; }
		});
		const release = () => {
			if (!this.pointerDown) { return; }
			this.pointerDown = false;
			if (this.waiting && this.sliderIdle()) { const w = this.waiting; this.waiting = null; this.show(w); }
		};
		window.addEventListener("pointerup", release);
		window.addEventListener("pointercancel", release);
	}

	protected override onAppLoad() {
		this.loadEq();
		startSpectrum();
		onSpectrumState(state => {
			this.showSpectrumSettings(state.settings);
			this.showSpectrumHint(state.available, state.message, state.settings.enabled !== false);
		});
	}

	protected override onComponentChange(_c: string, isThis: boolean) {
		this.hidden = !isThis;
	}

	// --- equaliser ---

	protected buildEq() {
		BANDS.forEach(band => {
			const box = html.node("div", { className: "eq-band" }, "", this.bandsBox);
			const value = html.node("output", {}, "0", box);
			const holder = html.node("div", { className: "eq-slider" }, "", box);
			const input = html.node("input", { type: "range", min: "-12", max: "12", step: "1", value: "0" }, "", holder);
			input.setAttribute("aria-label", `${band.label} Hz`);
			html.node("span", {}, band.label, box);
			this.bandSliders.push(slider(input, value, v => signed(v, ""), () => {
				this.queue({ bands: this.bandSliders.map(s => Number(s.input.value)) });
				this.syncPreset();
				this.syncClip();
			}));
		});

		const preampInput = html.query(this, ".eq-preamp", HTMLInputElement);
		this.preamp = slider(preampInput, html.query(this, ".eq-preamp-value", HTMLElement), v => signed(v, " dB"), v => { this.queue({ preamp: v }); this.syncClip(); });
		const balanceInput = html.query(this, ".eq-balance", HTMLInputElement);
		this.balance = slider(balanceInput, html.query(this, ".eq-balance-value", HTMLElement), v => v == 0 ? "centre" : (v < 0 ? `L ${-v}` : `R ${v}`), v => this.queue({ balance: v }));

		this.enabled.addEventListener("change", () => { this.queue({ enabled: this.enabled.checked }, true); this.syncClip(); });
		this.preset.addEventListener("change", () => this.applyPreset());
		this.reset.addEventListener("click", async () => {
			this.cancelQueued();
			const id = ++this.requestId;
			const result = await postJson<EqResult>("/eq/reset", {});
			if (id == this.requestId) { this.show(result); }
		});
	}

	protected async loadEq() {
		try {
			const res = await fetch("/eq", { cache: "no-store" });
			this.show(await res.json() as EqResult);
		} catch (e) {
			this.message.textContent = `Could not load the equaliser: ${e}`;
		}
	}

	protected cancelQueued() {
		if (this.sendTimer !== null) { clearTimeout(this.sendTimer); this.sendTimer = null; }
		this.pending = {};
	}

	// Sliders send while they move: changes are collected and sent together a moment later
	protected queue(change: Partial<EqSettings>, now = false) {
		Object.assign(this.pending, change);
		if (this.sendTimer !== null) { clearTimeout(this.sendTimer); }
		this.sendTimer = window.setTimeout(() => this.flush(), now ? 0 : SEND_DELAY_MS);
	}

	protected async flush() {
		const body = this.pending;
		this.cancelQueued();
		const id = ++this.requestId;
		try {
			const result = await postJson<EqResult>("/eq", body);
			if (id != this.requestId) { return; } // a newer request is under way: its answer is the one to show
			if (!this.sliderIdle()) { this.waiting = result; this.showMessage(result); return; } // do not move the slider under the finger
			this.show(result);
		} catch (e) {
			this.message.textContent = `Not saved: ${e}`;
		}
	}

	protected applyPreset() {
		const name = this.preset.value;
		const values = this.view?.presets[name];
		if (!values) { return; }
		values.forEach((v, i) => this.bandSliders[i]?.set(v));
		// choosing a preset switches the equaliser on: that is why it was chosen
		this.enabled.checked = true;
		this.queue({ bands: [...values], enabled: true }, true);
	}

	// "clipping risk" hint: a band plus the preamp above +12 dB (only when the equaliser is on)
	protected syncClip() {
		const box = html.query(this, ".eq-clip", HTMLElement);
		box.hidden = !(this.enabled.checked && clippingRisk({ preamp: Number(this.preamp.input.value), bands: this.bandSliders.map(s => Number(s.input.value)) }));
	}

	protected syncPreset() {
		this.preset.value = presetName(this.bandSliders.map(s => Number(s.input.value))) || CUSTOM;
	}

	// no slider is held and no change is waiting to be sent
	protected sliderIdle(): boolean {
		return !this.pointerDown && this.sendTimer === null;
	}

	protected showMessage(result: EqResult) {
		if (!result.ok) { this.message.textContent = `Not saved: ${result.error}`; return; }
		const text = result.view.message;
		this.message.textContent = text;
		this.message.className = text ? "eq-message eq-problem" : "eq-message";
	}

	protected show(result: EqResult) {
		if (!result.ok) { this.message.textContent = `Not saved: ${result.error}`; return; }
		this.waiting = null;
		const view = result.view;
		this.view = view;

		if (this.preset.options.length == 0) {
			html.node("option", { value: CUSTOM }, "Custom", this.preset);
			for (const name of Object.keys(view.presets)) { html.node("option", { value: name }, name, this.preset); }
		}
		this.enabled.checked = view.settings.enabled;
		view.settings.bands.forEach((v, i) => this.bandSliders[i]?.set(v));
		this.preamp.set(view.settings.preamp);
		this.balance.set(view.settings.balance);
		this.syncPreset();
		this.syncClip();
		this.dataset["enabled"] = view.settings.enabled ? "1" : "";

		if (!view.available) {
			this.message.textContent = view.message;
			this.message.className = "eq-message eq-problem";
		} else if (view.message) {
			this.message.textContent = view.message;
			this.message.className = "eq-message eq-problem";
		} else {
			this.message.textContent = "";
			this.message.className = "eq-message";
		}
	}

	// --- spectrum analyser settings ---

	protected buildSpectrum() {
		const num = (name: string, format: (v: number) => string, scale = 1) => {
			const input = html.query(this, `[name=sp-${name}]`, HTMLInputElement);
			const key = name as keyof SpectrumSettings;
			this.spectrumControls[name] = input;
			this.spectrumSliders[name] = slider(input, html.query(this, `.sp-${name}-value`, HTMLElement), format,
				v => this.queueSpectrum({ [key]: v * scale }));
		};
		num("peakHoldMs", v => `${v} ms`);
		num("peakFallPerSec", v => `${v.toFixed(1)}/s`);
		num("barFallPerSec", v => `${v.toFixed(1)}/s`);
		num("agcReleaseMs", v => `${(v / 1000).toFixed(1)} s`);
		num("offsetMs", v => `${v} ms`);

		const segments = html.query(this, "[name=sp-segments]", HTMLSelectElement);
		segments.addEventListener("change", () => this.queueSpectrum({ segments: Number(segments.value) }));
		this.spectrumControls["segments"] = segments;

		const enabled = html.query(this, "[name=sp-enabled]", HTMLInputElement);
		enabled.addEventListener("change", () => {
			this.greySpectrum(enabled.checked);
			this.queueSpectrum({ enabled: enabled.checked });
		});
		this.spectrumEnabled = enabled; // not in spectrumControls: it stays usable when the rest is greyed out

		const agc = html.query(this, "[name=sp-agc]", HTMLInputElement);
		agc.addEventListener("change", () => this.queueSpectrum({ agc: agc.checked }));
		this.spectrumControls["agc"] = agc;

		for (const [name, input] of Object.entries(this.spectrumControls)) {
			const limits = SPECTRUM_LIMITS[name as keyof SpectrumSettings];
			if (input instanceof HTMLInputElement && input.type == "range" && limits) {
				input.min = String(limits[0]);
				input.max = String(limits[1]);
			}
		}
		html.query(this, ".spectrum-hint pre", HTMLElement).textContent = FIFO_HINT;
	}

	protected queueSpectrum(change: Partial<SpectrumSettings>) {
		Object.assign(this.spectrumPending, change);
		if (this.spectrumTimer !== null) { clearTimeout(this.spectrumTimer); }
		this.spectrumTimer = window.setTimeout(async () => {
			const body = this.spectrumPending;
			this.spectrumPending = {};
			this.spectrumTimer = null;
			try {
				const result = await postJson<SpectrumResult>("/spectrum/settings", body);
				if (!result.ok) { alert(`Not saved: ${result.error}`); }
				if ("enabled" in body) { pokeSpectrum(); } // the strip appears or goes at once, not at the next poll
			} catch (e) {
				alert(`Not saved: ${e}`);
			}
		}, SEND_DELAY_MS);
	}

	// The server pushes its settings over the WebSocket, so all pages agree
	protected showSpectrumSettings(s: SpectrumSettings) {
		if (this.spectrumTimer !== null) { return; } // the user is moving a slider: do not fight it
		for (const [name, slider] of Object.entries(this.spectrumSliders)) {
			slider.set(Number(s[name as keyof SpectrumSettings]));
		}
		const segments = this.spectrumControls["segments"];
		if (segments instanceof HTMLSelectElement) { segments.value = String(s.segments); }
		const agc = this.spectrumControls["agc"];
		if (agc instanceof HTMLInputElement) { agc.checked = s.agc; }
		this.spectrumEnabled.checked = s.enabled !== false;
		this.greySpectrum(s.enabled !== false);
	}

	// the other spectrum controls make no sense while the analyser is off
	protected greySpectrum(enabled: boolean) {
		for (const input of Object.values(this.spectrumControls)) { input.disabled = !enabled; }
		html.query(this, ".sp-options", HTMLElement).classList.toggle("sp-off", !enabled);
	}

	protected showSpectrumHint(available: boolean, message: string, enabled: boolean) {
		const hint = html.query(this, ".spectrum-hint", HTMLElement);
		hint.hidden = available || !enabled;
		html.query(this, ".spectrum-hint .spectrum-message", HTMLElement).textContent = message;
	}
}

customElements.define("cyp-eq", Equaliser);
