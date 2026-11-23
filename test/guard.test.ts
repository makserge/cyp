import { test } from "node:test";
import assert from "node:assert/strict";
import * as os from "os";
import { ErrorPolicy, allowedHostnames, checkRequest, checkUpgrade, hostAllowed, isJsonContentType, originAllowed, parseHost, safeUrl } from "../guard.js";

const allowed = allowedHostnames("music.lan, Proxy.Example:8443");
const json = "application/json";

test("Host header parsing", () => {
	assert.deepEqual(parseHost("Localhost:8080"), { hostname: "localhost", port: "8080" });
	assert.deepEqual(parseHost("[::1]:8080"), { hostname: "::1", port: "8080" });
	assert.deepEqual(parseHost("192.168.1.5"), { hostname: "192.168.1.5", port: "" });
	assert.equal(parseHost("evil.com/x"), null);
	assert.equal(parseHost(""), null);
});

test("the allow-list holds localhost, loopback, the own names and ALLOWED_HOSTS; other names are refused (DNS rebinding)", () => {
	for (const h of ["localhost:8080", "127.0.0.1:8080", "[::1]:8080", "music.lan", "proxy.example:8443"]) { assert.ok(hostAllowed(h, allowed), h); }
	assert.ok(allowed.has(os.hostname().toLowerCase()));
	assert.equal(hostAllowed("attacker.example:8080", allowed), false);
	assert.equal(hostAllowed("10.99.99.99:8080", allowed), false);
	assert.equal(hostAllowed(undefined, allowed), false);
});

test("Origin: absent is fine (curl, apps); the same host and port is fine; anything else is refused", () => {
	assert.ok(originAllowed(undefined, "cyp.local:8080"));
	assert.ok(originAllowed("http://cyp.local:8080", "cyp.local:8080"));
	assert.ok(originAllowed("http://CYP.local:8080", "cyp.local:8080"));
	assert.equal(originAllowed("http://evil.example", "cyp.local:8080"), false);
	assert.equal(originAllowed("http://cyp.local:9999", "cyp.local:8080"), false);
	assert.equal(originAllowed("null", "cyp.local:8080"), false);
	assert.equal(originAllowed("file://x", "cyp.local:8080"), false);
});

test("content type must be JSON", () => {
	assert.ok(isJsonContentType("application/json"));
	assert.ok(isJsonContentType("Application/JSON; charset=utf-8"));
	assert.equal(isJsonContentType("text/plain"), false);
	assert.equal(isJsonContentType("application/jsonx"), false);
	assert.equal(isJsonContentType("application/x-www-form-urlencoded"), false);
	assert.equal(isJsonContentType(undefined), false);
});

test("checkRequest: every state-changing POST needs an allowed Host, a matching Origin and JSON", () => {
	const ok = { method: "POST", host: "localhost:8080", origin: "http://localhost:8080", contentType: json };
	assert.equal(checkRequest(ok, allowed), null);
	assert.equal(checkRequest({ ...ok, origin: undefined }, allowed), null);
	assert.equal(checkRequest({ ...ok, host: "evil.example" }, allowed)?.status, 421);
	assert.equal(checkRequest({ ...ok, origin: "http://evil.example" }, allowed)?.status, 403);
	assert.equal(checkRequest({ ...ok, contentType: "text/plain" }, allowed)?.status, 415);
	assert.equal(checkRequest({ ...ok, contentType: undefined }, allowed)?.status, 415);
	assert.equal(checkRequest({ ...ok, method: "PUT", contentType: "text/plain" }, allowed)?.status, 415);
});

test("checkRequest: a GET needs an allowed Host (this protects the key in /fetch/settings from a rebinding page) but no JSON type", () => {
	const get = { method: "GET", host: "localhost:8080", origin: undefined, contentType: undefined };
	assert.equal(checkRequest(get, allowed), null);
	assert.equal(checkRequest({ ...get, host: "rebound.attacker.example:8080" }, allowed)?.status, 421);
	assert.equal(checkRequest({ ...get, origin: "http://evil.example" }, allowed)?.status, 403);
});

test("checkUpgrade: Host and Origin, no content type", () => {
	assert.equal(checkUpgrade({ host: "localhost:8080", origin: undefined }, allowed), null);
	assert.equal(checkUpgrade({ host: "localhost:8080", origin: "http://localhost:8080" }, allowed), null);
	assert.equal(checkUpgrade({ host: "localhost:8080", origin: "http://evil.example" }, allowed)?.status, 403);
	assert.equal(checkUpgrade({ host: "evil.example", origin: undefined }, allowed)?.status, 421);
});

test("safeUrl never throws: // and malformed URLs give null", () => {
	assert.equal(safeUrl("//"), null);
	assert.equal(safeUrl("//evil.example/eq"), null);
	assert.equal(safeUrl("http://[bad"), null);
	assert.equal(safeUrl("no-slash"), null);
	assert.equal(safeUrl("/eq?x=1")?.pathname, "/eq");
	assert.equal(safeUrl(undefined)?.pathname, "/");
	assert.doesNotThrow(() => { for (const u of ["", "/", "//", "///", "/\\", "\u0000", "/%", "?", "http://", "/..//", "//[::1"]) { safeUrl(u); } });
});

test("error policy: keeps serving, but exits on a fatal code or a flood", () => {
	const policy = new ErrorPolicy(3, 1000);
	assert.equal(policy.shouldExit(new Error("one"), 0), false);
	assert.equal(policy.shouldExit(new Error("two"), 10), false);
	assert.equal(policy.shouldExit(new Error("three"), 20), false);
	assert.equal(policy.shouldExit(new Error("four"), 30), true);
	assert.equal(policy.shouldExit(new Error("later"), 5000), false); // the window has passed
	const listen = Object.assign(new Error("in use"), { code: "EADDRINUSE" });
	assert.equal(new ErrorPolicy().shouldExit(listen), true);
});
