#!/usr/bin/env node
// Two open Figma files must be two bridge sessions. The plugin used to never
// announce which file it was, so both polled as "_default" and shared a queue.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function assert(label, ok, detail = "") {
  if (ok) { console.log("  ✓", label); passed++; } else { console.error("  ✗", label, detail ? "— " + detail : ""); failed++; }
}

// Run the real entry file against a fake figma and collect what it posts to the UI.
function boot(fileName) {
  const posted = [];
  const figma = {
    root: { name: fileName },
    showUI() {},
    ui: { postMessage: (m) => posted.push(m), onmessage: null },
    clientStorage: { getAsync: async () => null, setAsync: async () => {} },
  };
  const ctx = vm.createContext({ figma, __html__: "", handlers: {}, Math, String, Array, Object, Promise });
  vm.runInContext(readFileSync(resolve(REPO, "src/plugin/main.js"), "utf8"), ctx);
  return { posted, figma };
}

console.log("\n[plugin announces its file]");
const a = boot("Dashboard v2 (Copy)");
const info = a.posted.find((m) => m.type === "session-info");
assert("session-info is posted on load", !!info);
assert("session-info carries the plugin version", typeof info.version === "string" && info.version.length > 0, String(info.version));
assert("carries the file name", info && info.fileName === "Dashboard v2 (Copy)");
assert("id is a readable slug plus a suffix", info && /^dashboard-v2-copy-[a-z0-9]{1,4}$/.test(info.sessionId), info && info.sessionId);

console.log("\n[two files, or the same file twice, get different ids]");
const b = boot("Onboarding");
const c = boot("Dashboard v2 (Copy)");
const idB = b.posted.find((m) => m.type === "session-info").sessionId;
const idC = c.posted.find((m) => m.type === "session-info").sessionId;
assert("different files differ", info.sessionId !== idB);
assert("same file name opened twice still differs", info.sessionId !== idC);

console.log("\n[UI asking for settings is answered with the id again]");
a.posted.length = 0;
await a.figma.ui.onmessage({ type: "settings-get" });
assert("session-info follows the settings reply", a.posted.some((m) => m.type === "session-info"));

console.log("\n[empty or odd file names still give a usable id]");
const d = boot("日本語");
assert("non-ASCII name falls back to 'file'", /^file-/.test(d.posted.find((m) => m.type === "session-info").sessionId));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
