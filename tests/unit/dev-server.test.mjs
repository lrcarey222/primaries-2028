/* .claude/launch.json — the local preview server. Loopback only, never serves
   outside the repo root, and refuses to start anywhere but the repo root. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { dirname } from "node:path";
import { paths } from "../../scripts/lib/io.js";

const cfg = JSON.parse(readFileSync(paths.from(".claude", "launch.json"), "utf8"));
const server = cfg.configurations.find((c) => c.name === "superdelegates-site");
const script = server.runtimeArgs[server.runtimeArgs.indexOf("-e") + 1];

test("the preview server binds loopback only", () => {
  assert.match(script, /\.listen\(8137,\s*'127\.0\.0\.1'\)/);
});

test("the preview server refuses to start outside the repo root", () => {
  const r = spawnSync(process.execPath, ["-e", script], { cwd: dirname(paths.from(".")), encoding: "utf8", timeout: 10000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /refusing to serve/);
});

const get = (port, path) => new Promise((resolve, reject) => {
  // A raw path, so "/../x" reaches the server unnormalised.
  const req = request({ host: "127.0.0.1", port, path, method: "GET" }, (res) => { res.resume(); resolve(res.statusCode); });
  req.on("error", reject);
  req.end();
});

test("the preview server serves the repo and nothing beside it", async () => {
  const port = 20000 + (process.pid % 10000); // literal-ok: an unprivileged test port
  const child = spawn(process.execPath, ["-e", script.replace(".listen(8137,", `.listen(${port},`)], { cwd: paths.from("."), stdio: "ignore" });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { await get(port, "/package.json"); up = true; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    assert.ok(up, "server started");
    assert.equal(await get(port, "/package.json"), 200);
    const sibling = `/../${paths.from(".").split(/[\\/]/).filter(Boolean).pop()}-suffix/secret.txt`;
    assert.equal(await get(port, sibling), 403, "a sibling directory sharing the repo's name prefix is out of bounds");
    assert.equal(await get(port, "/%2e%2e/%2e%2e/etc/hosts"), 403);
    assert.equal(await get(port, "/%E0%A4%A"), 400, "a malformed escape does not crash the server");
    assert.equal(await get(port, "/package.json"), 200, "still up");
  } finally {
    child.kill();
  }
});
