// A timer loop of async steps that can never run two steps at the same time (tested in test/loop-guard.test.ts).
// kick() starts it if idle; halt() stops it, after the step that is running (so a step never loses what it uses).
export class SingleLoop {
	private timer: NodeJS.Timeout | null = null;
	private running = false;
	private halting = false;

	// step returns the delay in ms until the next step, or null to end the loop. onIdle runs whenever the loop has ended.
	constructor(private step: () => Promise<number | null>, private onIdle: () => void, private onError: (error: unknown) => void = () => {}) {}

	get active(): boolean { return this.running || this.timer !== null; }

	kick(): void {
		this.halting = false;
		if (this.running || this.timer) { return; }
		this.schedule(0);
	}

	halt(): void {
		if (this.running) { this.halting = true; return; }
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
			this.onIdle();
		}
	}

	private schedule(delay: number): void {
		this.timer = setTimeout(() => { this.timer = null; void this.run(); }, delay);
	}

	private async run(): Promise<void> {
		this.running = true;
		let next: number | null = 1000;
		try {
			next = await this.step();
		} catch (error) {
			this.onError(error); // the loop goes on
		}
		this.running = false;
		if (next === null || this.halting) {
			this.halting = false;
			this.onIdle();
		} else {
			this.schedule(next);
		}
	}
}
