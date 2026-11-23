import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { assertNoSymlinks, writeFileAtomic } from "../fs-safe.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyp-fs-"));

test("atomic write replaces the file and leaves no temp file", () => {
	const file = path.join(dir, "a.json");
	writeFileAtomic(file, "one");
	writeFileAtomic(file, "two");
	assert.equal(fs.readFileSync(file, "utf8"), "two");
	assert.deepEqual(fs.readdirSync(dir).filter(n => n.endsWith(".tmp")), []);
});

test("a failed atomic write keeps the old file and removes the temp file", () => {
	const file = path.join(dir, "b.json");
	writeFileAtomic(file, "old");
	// the target is a directory: the rename fails after the temp file was written
	const target = path.join(dir, "c.json");
	fs.mkdirSync(target);
	assert.throws(() => writeFileAtomic(target, "new"));
	assert.deepEqual(fs.readdirSync(dir).filter(n => n.endsWith(".tmp")), []);
	assert.equal(fs.readFileSync(file, "utf8"), "old");
	// a folder that does not exist
	assert.throws(() => writeFileAtomic(path.join(dir, "nope", "x.json"), "x"));
});

test("symlinked sync subfolders are refused, plain and missing ones are fine", (t) => {
	const root = fs.mkdtempSync(path.join(dir, "root-"));
	const outside = fs.mkdtempSync(path.join(dir, "outside-"));
	fs.mkdirSync(path.join(root, "Album"));
	assert.doesNotThrow(() => assertNoSymlinks(root, ["Album", "x.mp3"]));
	assert.doesNotThrow(() => assertNoSymlinks(root, ["New", "Deeper", "x.mp3"]));
	try {
		fs.symlinkSync(outside, path.join(root, "Link"), "junction");
	} catch (e) {
		t.skip("symlinks are not available here");
		return;
	}
	assert.throws(() => assertNoSymlinks(root, ["Link", "x.mp3"]), /symbolic link/);
});
