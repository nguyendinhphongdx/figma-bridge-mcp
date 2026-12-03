#!/usr/bin/env node
/** Every module the server imports must be in the npm tarball (package.json "files"). */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

let failed = 0;
const ok = (label, cond, detail = "") => { console.log(cond ? "  ✓" : "  ✗", label, cond ? "" : detail); if (!cond) failed++; };

const packed = new Set(JSON.parse(execSync("npm pack --dry-run --json", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))[0].files.map((f) => f.path.split(String.fromCharCode(92)).join("/")));

const seen = new Set(), queue = ["server/index.js", "server/cli.js"];
while (queue.length) {
  const f = queue.pop();
  if (seen.has(f)) continue;
  seen.add(f);
  const src = fs.readFileSync(f, "utf8");
  for (const m of src.matchAll(/(?:from\s+|import\s*\()\s*["'](\.{1,2}\/[^"']+)["']/g)) {
    queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1])));
  }
}

console.log("\n── tarball covers the server's imports ──");
for (const f of [...seen].sort()) ok(f + " is packed", packed.has(f), "missing from package.json files");
ok("the plugin is packed", packed.has("plugin/code.js") && packed.has("plugin/ui.html") && packed.has("plugin/manifest.json"));

console.log(failed ? "\n" + failed + " FAILED" : "\nall passed");
process.exit(failed ? 1 : 0);
