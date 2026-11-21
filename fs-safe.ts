// File helpers of the server (tested in test/fs-safe.test.ts).
import * as fs from "fs";
import * as path from "path";

// Atomic write: the data goes to a temporary file next to the target, is flushed to disk and then renamed over it,
// so a power loss or kill leaves either the old or the new file, never a truncated one.
export function writeFileAtomic(file: string, data: string, mode = 0o644): void {
	const temp = `${file}.${process.pid}.tmp`;
	let fd: number | null = null;
	try {
		fd = fs.openSync(temp, "w", mode);
		fs.writeSync(fd, data);
		try { fs.fsyncSync(fd); } catch (e) { /* not supported on this file system: the rename is still atomic */ }
		fs.closeSync(fd);
		fd = null;
		fs.renameSync(temp, file);
	} catch (error) {
		if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* ignore */ } }
		try { fs.unlinkSync(temp); } catch (e) { /* no temp file */ }
		throw error;
	}
}

// Refuses a symbolic link on the way from root (itself not checked: the user set it) down through parts: a symlinked
// subfolder (or file) could redirect a write out of the sync folder. Parts that do not exist yet are fine.
export function assertNoSymlinks(root: string, parts: readonly string[]): void {
	let current = root;
	for (const part of parts) {
		current = path.join(current, part);
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(current);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code == "ENOENT") { return; } // the rest does not exist: it will be created plain
			throw e;
		}
		if (stat.isSymbolicLink()) { throw new Error(`${current} is a symbolic link: not followed`); }
	}
}
