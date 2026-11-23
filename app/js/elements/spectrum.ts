// The spectrum analyser strip below the player: one fixed preset (spectrum-preset.ts), no options. The server forwards the
// audio of MPD's fifo output (spectrum.ts, over spectrum-client.ts); spectrum-am.ts analyses it in plain JavaScript and
// draws it on a canvas. No Web Audio is involved, so no tap or click is needed: the strip starts by itself when audio
// arrives. It hides itself when the server has no MPD fifo output, and it asks for nothing while it is hidden or the tab
// is in the background.
import Component from "../component.js";
import * as html from "../html.js";
import { onSpectrumPcm, onSpectrumState, startSpectrum, wantSpectrumAudio } from "../spectrum-client.js";
import type { SpectrumState } from "../../../spectrum-frame.js";
import { AmView, amSupported } from "../spectrum-am.js";


class Spectrum extends Component {
	protected host = html.node("div", { className: "am-host" }, "", this);
	protected am: AmView | null = null;
	protected available = false;

	override connectedCallback() {
		super.connectedCallback();
		this.hidden = true;
		document.addEventListener("visibilitychange", () => this.updateWanted());
	}

	protected override onAppLoad() {
		if (!amSupported()) { return; } // no canvas / animation frames: no strip
		onSpectrumState(state => this.onState(state));
		onSpectrumPcm(frame => this.am?.push(frame));
		startSpectrum();
	}

	protected onState(state: SpectrumState) {
		this.available = state.available;
		this.hidden = !state.available;
		if (state.available && !this.am) {
			try {
				this.am = new AmView(this.host);
			} catch (e) {
				console.log("spectrum: the analyser is not available:", e);
				this.hidden = true;
			}
		}
		this.updateWanted();
	}

	// Nothing is asked of the server while hidden; raw audio as soon as the strip is on screen and the tab visible
	protected updateWanted() {
		const visible = this.available && !this.hidden && document.visibilityState == "visible";
		this.am?.show(visible);
		wantSpectrumAudio(visible && !!this.am);
	}
}

customElements.define("cyp-spectrum", Spectrum);
