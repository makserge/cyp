import { test } from "node:test";
import assert from "node:assert/strict";
import { SingleLoop } from "../loop-guard.js";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

test("kick while a step is in progress does not start a second chain", async () => {
	let concurrent = 0;
	let maxConcurrent = 0;
	let steps = 0;
	const loop = new SingleLoop(async () => {
		concurrent++; maxConcurrent = Math.max(maxConcurrent, concurrent);
		steps++;
		await sleep(15); // like a read waiting in the thread pool
		concurrent--;
		return 5;
	}, () => {});
	loop.kick();
	await sleep(5);
	loop.kick(); loop.kick(); // visible message, client connect, client close
	await sleep(40);
	loop.kick();
	await sleep(40);
	loop.halt();
	await sleep(40);
	assert.equal(maxConcurrent, 1);
	assert.ok(steps >= 3);
});

test("halt during a step waits for it, then ends the loop and runs onIdle once", async () => {
	let idle = 0;
	let steps = 0;
	let release!: () => void;
	const loop = new SingleLoop(async () => { steps++; await new Promise<void>(r => { release = r; }); return 1; }, () => { idle++; });
	loop.kick();
	await sleep(5);
	loop.halt();
	assert.equal(idle, 0); // the step still runs: nothing is closed under it
	release();
	await sleep(20);
	assert.equal(idle, 1);
	assert.equal(steps, 1);
	assert.equal(loop.active, false);
});

test("halt while waiting for the timer ends at once; kick after halt starts again", async () => {
	let idle = 0;
	let steps = 0;
	const loop = new SingleLoop(async () => { steps++; return 50; }, () => { idle++; });
	loop.kick();
	await sleep(10);
	loop.halt();
	assert.equal(idle, 1);
	await sleep(70);
	assert.equal(steps, 1);
	loop.kick();
	await sleep(10);
	assert.equal(steps, 2);
	loop.halt();
});

test("a failing step is reported and the loop goes on", async () => {
	let calls = 0;
	const errors: unknown[] = [];
	const loop = new SingleLoop(async () => { calls++; if (calls == 1) { throw new Error("boom"); } return calls < 3 ? 1 : null; }, () => {}, e => errors.push(e));
	loop.kick();
	await sleep(1100);
	assert.equal(errors.length, 1);
	assert.ok(calls >= 3);
});
