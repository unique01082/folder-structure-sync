import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const conf = JSON.parse(readFileSync(join(process.cwd(), "apps/desktop/src-tauri/tauri.conf.json"), "utf8"));
const csp = conf.app.security.csp;

test("Tauri webview has a strict CSP (not null)", () => {
  assert.equal(typeof csp, "object");
  assert.notEqual(csp, null);
});

test("CSP denies remote scripts, remote connections, plugins and framing", () => {
  assert.equal(csp["default-src"], "'self'");
  assert.equal(csp["script-src"], "'self'");
  assert.equal(csp["object-src"], "'none'");
  assert.equal(csp["frame-ancestors"], "'none'");
  for (const [directive, value] of Object.entries(csp)) {
    assert.ok(!/\*|https?:\/\/(?!ipc\.localhost|asset\.localhost)/.test(value), `${directive} must not allow remote origins: ${value}`);
    if (directive.startsWith("script-src")) assert.ok(!value.includes("unsafe"), `${directive} must not allow unsafe`);
  }
});
