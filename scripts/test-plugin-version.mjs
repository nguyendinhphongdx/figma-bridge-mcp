#!/usr/bin/env node
/** plugin/code.js is generated: its version must match package.json (build after bumping, not before). */
import fs from "node:fs";

let failed = 0;
const ok = (label, cond, detail = "") => { console.log(cond ? "  ✓" : "  ✗", label, cond ? "" : detail); if (!cond) failed++; };

const { version } = JSON.parse(fs.readFileSync("package.json", "utf8"));
const code = fs.readFileSync("plugin/code.js", "utf8");
const found = [...code.matchAll(/version:\s*"([0-9][^"]*)"/g)].map((m) => m[1]);
ok("plugin/code.js carries a version", found.length > 0);
ok("every version in plugin/code.js is package.json's (" + version + ")", found.every((v) => v === version), "found " + found.join(", ") + "; run npm run build:plugin");
ok("no unreplaced placeholder is left", !code.includes("{{PLUGIN_VERSION}}"));

console.log(failed ? "\n" + failed + " FAILED" : "\nall passed");
process.exit(failed ? 1 : 0);
