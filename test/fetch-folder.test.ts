import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import * as fetcher from "../fetcher.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyp-fetch-"));
const settingsPath = path.join(dir, "fetch.json");
process.env["FETCH_SETTINGS"] = settingsPath;
process.env["MPD_CONF"] = path.join(dir, "mpd.conf");
fs.writeFileSync(process.env["MPD_CONF"], "music_directory \"/music/library\"\n");
delete process.env["FETCH_DEFAULT_DIR"];

async function getSettings(): Promise<Record<string, unknown>> {
	const server = http.createServer((req, res) => { if (!fetcher.handle(req, res, new URL(req.url ?? "/", "http://localhost"))) { res.end("{}"); } });
	await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	try {
		return await new Promise((resolve, reject) => {
			http.get(`http://127.0.0.1:${port}/fetch/settings`, res => {
				let body = "";
				res.on("data", c => { body += c; });
				res.on("end", () => resolve(JSON.parse(body)));
			}).on("error", reject);
		});
	} finally { server.close(); }
}

test("fresh install (no fetch.json): the new default folder", async () => {
	assert.equal(fetcher.loadSettings().dir, "/srv/share/mpd/music/income");
	const s = await getSettings();
	assert.equal(s["effectiveDir"], "/srv/share/mpd/music/income");
});

test("existing install with an empty saved Folder keeps the old meaning: the MPD music folder", async () => {
	fs.writeFileSync(settingsPath, JSON.stringify({ enabled: true, url: "http://x", key: "k".repeat(20), dir: "", intervalMinutes: 60, rsgain: false }));
	assert.equal(fetcher.loadSettings().dir, "");
	const s = await getSettings();
	assert.equal(s["effectiveDir"], "/music/library");
	assert.equal(s["defaultDir"], "/srv/share/mpd/music/income");
});

test("an explicitly saved folder (also the new default) is used as saved; saving is atomic", async () => {
	const saved = fetcher.saveSettings({ enabled: false, url: "", key: "", dir: "/srv/share/mpd/music/income", intervalMinutes: 60, rsgain: false });
	assert.equal(saved.dir, "/srv/share/mpd/music/income");
	assert.equal((await getSettings())["effectiveDir"], "/srv/share/mpd/music/income");
	assert.deepEqual(fs.readdirSync(dir).filter(n => n.endsWith(".tmp")), []);
	// clearing the field in the form (saving "") is the old meaning again
	fetcher.saveSettings({ ...saved, dir: "" });
	assert.equal((await getSettings())["effectiveDir"], "/music/library");
});

test("a settings file without a dir entry counts as fresh; a partial save keeps the saved folder", () => {
	fs.writeFileSync(settingsPath, JSON.stringify({ url: "http://x" }));
	assert.equal(fetcher.loadSettings().dir, "/srv/share/mpd/music/income");
	fetcher.saveSettings({ dir: "/data/m", intervalMinutes: 60 });
	assert.equal(fetcher.saveSettings({ intervalMinutes: 30 }).dir, "/data/m");
});
