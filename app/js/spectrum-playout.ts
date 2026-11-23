// Timing of the server's raw audio chunks on the page (pure logic, tested in test/spectrum-pcm.test.ts and
// test/spectrum-dsp.test.ts; no Web Audio, no DOM). Times are seconds on the page's own clock, performance.now() / 1000.
//
// Each chunk (about 40 ms) gets a start time so that it follows the previous one without a gap (Playout). The first chunk,
// and the first one after a pause or an underrun, starts JITTER_MS later than it arrived: that is the jitter buffer (the
// chunks of the next 60 ms or so can be late without a hole). Every drawn frame, PlayoutFeed hands the analyser the audio
// whose start time has come, as a sample clock would: the analyser then sees a continuous signal that is delayed by the
// jitter buffer, which is what keeps the picture in step with the sound. The picture is therefore about 60 ms plus half
// the analyser window behind the MPD fifo; there is no user setting.

export const JITTER_MS = 60; // the buffer that absorbs network jitter
export const EXTRA_AHEAD_MS = 250; // a chunk that would play later than JITTER_MS + this means the page fell behind (a burst after a stall): resync

// at: page time (seconds) to start the chunk; flush: the page was too far behind, so what is still queued must be
// dropped (it is stale) and this chunk starts a new timeline at once, with the normal buffer
export interface Placed { at: number; flush: boolean }

export class Playout {
	private next = 0; // time at which the next chunk should start; 0 = nothing scheduled
	private lastSeq: number | null = null;
	missed = 0; // chunks the server made that never arrived (counted from gaps in the sequence numbers)
	resyncs = 0; // times the queue was thrown away because the page was too far behind
	restarts = 0; // times the timeline had to be restarted (underruns, first chunk)

	// Forget the timeline (the page was hidden, the socket reconnected)
	reset(): void {
		this.next = 0;
		this.lastSeq = null;
	}

	// `now`: the page clock in seconds, `duration`: seconds of audio in the chunk, `seq`: its sequence number
	place(now: number, duration: number, seq: number): Placed {
		const latency = JITTER_MS / 1000;
		if (this.lastSeq !== null) {
			const gap = ((seq - this.lastSeq - 1) >>> 0);
			if (gap > 0 && gap < 0x7fffffff) { this.missed += gap; }
		}
		this.lastSeq = seq;
		let flush = false;
		if (this.next <= now) { // first chunk, or the buffer ran dry
			this.next = now + latency;
			this.restarts++;
		} else if (this.next - now > latency + EXTRA_AHEAD_MS / 1000) {
			// far ahead of the clock: the queued audio is old by now. Keeping it (or dropping the new chunks) would leave
			// the picture that far behind the sound for good, so the queue goes and playback restarts from this chunk.
			this.next = now + latency;
			this.resyncs++;
			flush = true;
		}
		const at = this.next;
		this.next += duration;
		return { at, flush };
	}
}

// What the feed writes the audio into (SpectrumAnalyser in spectrum-dsp.ts): `count` frames of interleaved samples from
// frame `start` of `samples`, or silence
export interface SampleSink {
	readonly size: number; // the analyser window in samples: audio older than this is of no use
	writeFrames(samples: Int16Array, channels: number, start: number, count: number): void;
	writeZeros(count: number): void;
}

interface Queued { at: number; samples: Int16Array; channels: number; frames: number; pos: number }

// The sample clock that replaces the AudioContext: chunks wait in a queue with their start time (from Playout) and
// advance(now) delivers to the sink everything that has become "audible" since the last call, in order, with silence where
// a chunk starts later than the previous one ended (an underrun). Allocates one small object per chunk, nothing per frame.
export class PlayoutFeed {
	private queue: Queued[] = [];
	private clock: number | null = null; // time up to which the sink has been fed; null = not started
	constructor(private sink: SampleSink, public rate: number) {}

	get queued(): number { return this.queue.length; }

	// A chunk to be heard from time `at` (Playout.place)
	add(at: number, samples: Int16Array, channels: number): void {
		const frames = Math.floor(samples.length / channels);
		if (frames > 0) { this.queue.push({ at, samples, channels, frames, pos: 0 }); }
	}

	// Throw away what is queued (a resync): what was already delivered stays
	dropQueued(): void { this.queue.length = 0; }

	// Forget everything (the strip was hidden)
	reset(): void {
		this.queue.length = 0;
		this.clock = null;
	}

	// Deliver the audio of the time since the last call, up to `now`
	advance(now: number): void {
		const rate = this.rate;
		if (this.clock === null) { this.clock = now; return; }
		let clock = this.clock;
		const window = this.sink.size / rate;
		if (now - clock > window) { // stalled for longer than the analyser looks back: what was missed is not needed
			clock = now - window;
			while (this.queue.length > 0 && this.queue[0]!.at + (this.queue[0]!.frames - this.queue[0]!.pos) / rate <= clock) { this.queue.shift(); }
		}
		const half = 0.5 / rate;
		for (let guard = 0; guard < 4096 && clock < now; guard++) {
			const head = this.queue[0];
			if (head && head.at <= clock + half) { // this chunk is audible now
				const want = Math.floor((now - clock) * rate + 1e-3);
				if (want <= 0) { break; }
				const n = Math.min(head.frames - head.pos, want);
				this.sink.writeFrames(head.samples, head.channels, head.pos, n);
				head.pos += n;
				clock += n / rate;
				if (head.pos >= head.frames) { this.queue.shift(); }
			} else { // nothing audible yet: silence until the next chunk starts (or until now)
				const until = head ? Math.min(head.at, now) : now;
				const n = Math.floor((until - clock) * rate + 1e-3);
				if (n > 0) {
					this.sink.writeZeros(n);
					clock += n / rate;
				} else if (head && head.at <= now) {
					clock = head.at; // less than a sample to go: start the chunk
				} else {
					break;
				}
			}
		}
		this.clock = clock;
	}
}
