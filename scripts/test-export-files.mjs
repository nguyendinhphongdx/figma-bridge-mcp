#!/usr/bin/env node
/** figma_export_files: name sanitising, where files may go, safe writes, the tool flow, and the bridge's response cap. */
process.env.FIGMA_MCP_PORT = "47340";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const X = await import("../server/export-files.js");
const { BridgeServer } = await import("../server/bridge-server.js");

let failed = 0;
const ok = (label, cond, detail = "") => { console.log(cond ? "  ✓" : "  ✗", label, cond ? "" : detail); if (!cond) failed++; };
const throws = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };
const rejects = async (p) => { try { await p; return null; } catch (e) { return e.message; } };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fexp-"));
const cwd = path.join(tmp, "work");
fs.mkdirSync(cwd, { recursive: true });
process.chdir(cwd);                                   // default root = <cwd>/figma-exports
const def = path.join(fs.realpathSync.native(cwd), "figma-exports");

console.log("\n── names ──");
ok("Vietnamese title becomes an ASCII slug", X.slugify("01 Danh sách Workspace / Mockup") === "01-danh-sach-workspace-mockup", X.slugify("01 Danh sách Workspace / Mockup"));
ok("đ and Đ are handled", X.slugify("Đường Đi") === "duong-di");
ok("empty name falls back", X.slugify("///") === "export");
ok("Windows reserved names are defused", X.slugify("CON") === "_con" && X.slugify("nul") === "_nul");
ok("long names are capped", X.slugify("a".repeat(300)).length <= 80);
ok("extension follows format, not the caller", X.buildFileName("evil.exe", "png", { fromCaller: true }) === "evil-exe.png");
ok("a caller-given .png suffix is not doubled", X.buildFileName("home.png", "png", { fromCaller: true }) === "home.png");
ok("caller names with separators are rejected", /path separators/.test(throws(() => X.buildFileName("../x", "png", { fromCaller: true })) || "") && /path separators/.test(throws(() => X.buildFileName("a\\b", "png", { fromCaller: true })) || ""));
ok("duplicates are numbered", JSON.stringify(X.dedupeNames(["home.png", "home.png", "x.png", "home.png"])) === JSON.stringify(["home.png", "home-2.png", "x.png", "home-3.png"]));
ok("glob is anchored and case-insensitive", X.globToRegExp("Workspace/*").test("workspace/Home") && !X.globToRegExp("Workspace/*").test("My Workspace/Home") && X.globToRegExp("Home").test("home") && !X.globToRegExp("Home").test("Home 2"));
ok("glob escapes regex characters", X.globToRegExp("a.b(c)*").test("a.b(c)zzz") && !X.globToRegExp("a.b").test("axb"));

console.log("\n── where files may go ──");
const roots = X.allowedRoots({}, cwd);
ok("default root is ./figma-exports", roots[0] === def, roots[0]);
ok("omitted outputDir uses the default root", X.resolveOutputDir(undefined, roots) === def);
ok("a sub-folder of the root is allowed", X.resolveOutputDir(path.join(def, "a", "b"), roots) === path.join(def, "a", "b"));
ok("a folder outside is rejected", /outside the allowed/.test(throws(() => X.resolveOutputDir(os.tmpdir(), roots)) || ""));
ok(".. escaping the root is rejected", /outside the allowed/.test(throws(() => X.resolveOutputDir(path.join(def, "..", "..", "x"), roots)) || ""));
ok("a sibling that merely shares the prefix is rejected", /outside the allowed/.test(throws(() => X.resolveOutputDir(def + "-evil", roots)) || ""));
ok("relative paths are rejected", /absolute/.test(throws(() => X.resolveOutputDir("figma-exports/x", roots)) || ""));
if (process.platform === "win32") ok("UNC paths are rejected", /UNC/.test(throws(() => X.resolveOutputDir("\\\\server\\share\\x", roots)) || ""));
const extra = path.join(tmp, "drafts");
const roots2 = X.allowedRoots({ FIGMA_EXPORT_ROOTS: extra }, cwd);
ok("FIGMA_EXPORT_ROOTS adds a folder", roots2.length === 2 && X.resolveOutputDir(path.join(extra, "x"), roots2).endsWith(path.join("drafts", "x")));
// A link inside the root that points outside it must not be followed.
fs.mkdirSync(def, { recursive: true });
const outside = path.join(tmp, "outside"); fs.mkdirSync(outside);
let linked = false;
try { fs.symlinkSync(outside, path.join(def, "link"), "junction"); linked = true; } catch { /* no symlink rights */ }
if (linked) ok("a link pointing outside the root is rejected", /outside the allowed/.test(throws(() => X.resolveOutputDir(path.join(def, "link", "x"), roots)) || ""));
else console.log("  - symlink test skipped (cannot create links here)");

console.log("\n── safe writes ──");
const d = path.join(def, "w"); fs.mkdirSync(d, { recursive: true });
X.writeFileSafe(d, "a.png", Buffer.from("one"), false);
ok("first write succeeds", fs.readFileSync(path.join(d, "a.png"), "utf8") === "one");
ok("existing file is not replaced by default", /already exists/.test(throws(() => X.writeFileSafe(d, "a.png", Buffer.from("two"), false)) || "") && fs.readFileSync(path.join(d, "a.png"), "utf8") === "one");
X.writeFileSafe(d, "a.png", Buffer.from("two"), true);
ok("overwrite: true replaces it", fs.readFileSync(path.join(d, "a.png"), "utf8") === "two");

console.log("\n── tool flow (mock plugin) ──");
const PNG = Buffer.from("fakepng-bytes");
const calls = [];
const nodes = { "1:1": "Workspace/Danh sách", "1:2": "Workspace/Chi tiết", "1:3": "Workspace/Danh sách", "9:9": "Other" };
const mock = { sendOperation: async (op, params) => {
  calls.push(op);
  if (op === "export_image") { if (!nodes[params.id]) throw new Error("Node not found for export"); return { base64: PNG.toString("base64"), width: 800, height: 600, nodeId: params.id, nodeName: nodes[params.id] }; }
  if (op === "export_svg") return { svg: "<svg/>", width: 10, height: 10, nodeId: params.id };
  if (op === "get_node_detail") return { id: params.id, name: nodes[params.id] };
  if (op === "search_nodes") return { results: Object.entries(nodes).map(([id, name]) => ({ id, name, type: "FRAME" })).concat([{ id: "t:1", name: "Workspace/label", type: "TEXT" }]) };
  throw new Error("unexpected op " + op);
} };

let r = await X.exportFiles({ nodeIds: ["1:1", "1:2"] }, mock);
ok("exports into the default root and returns paths, not images", r.directory === def && r.files.length === 2 && r.files.every((f) => f.path.startsWith(def) && !("base64" in f)), JSON.stringify(r));
ok("file names come from the node names", r.files[0].path.endsWith("workspace-danh-sach.png") && r.files[1].path.endsWith("workspace-chi-tiet.png"), r.files.map((f) => f.path).join());
ok("bytes on disk match the export", fs.readFileSync(r.files[0].path).equals(PNG) && r.files[0].bytes === PNG.length && r.files[0].width === 800);
r = await X.exportFiles({ nodeIds: ["1:1"] }, mock);
ok("a second run does not overwrite and reports why", r.files.length === 0 && /already exists/.test(r.errors[0].error), JSON.stringify(r.errors));
r = await X.exportFiles({ nodeIds: ["1:1"], overwrite: true }, mock);
ok("overwrite: true succeeds", r.files.length === 1 && r.errors.length === 0);
r = await X.exportFiles({ namePattern: "Workspace/*", outputDir: path.join(def, "p") }, mock);
ok("namePattern exports matching frames only (not text, not other)", r.files.length === 3 && !r.files.some((f) => /other|label/.test(f.path)), JSON.stringify(r.files.map((f) => f.path)));
ok("two nodes with the same name get different files", new Set(r.files.map((f) => f.path)).size === 3);
r = await X.exportFiles({ nodeIds: ["1:2"], format: "svg", outputDir: path.join(def, "s") }, mock);
ok("svg is written as text with the right extension and name", r.files[0].path.endsWith("workspace-chi-tiet.svg") && fs.readFileSync(r.files[0].path, "utf8") === "<svg/>", JSON.stringify(r));
r = await X.exportFiles({ nodeIds: ["1:1", "nope"], outputDir: path.join(def, "m") }, mock);
ok("one failing node does not stop the others", r.files.length === 1 && r.errors.length === 1 && r.errors[0].nodeId === "nope", JSON.stringify(r));
r = await X.exportFiles({ nodeIds: ["1:1", "1:2"], fileNames: ["cover", "detail.png"], outputDir: path.join(def, "n") }, mock);
ok("caller file names are used", r.files[0].path.endsWith("cover.png") && r.files[1].path.endsWith("detail.png"));
ok("outside outputDir is refused before any export", /outside the allowed/.test(await rejects(X.exportFiles({ nodeIds: ["1:1"], outputDir: os.tmpdir() }, { sendOperation: async () => { throw new Error("must not be called"); } })) || ""));
ok("needs exactly one selector", /exactly one/.test(await rejects(X.exportFiles({}, mock)) || "") && /exactly one/.test(await rejects(X.exportFiles({ nodeIds: ["1:1"], namePattern: "x" }, mock)) || ""));
ok("bad format and scale are rejected", /format/.test(await rejects(X.exportFiles({ nodeIds: ["1:1"], format: "exe" }, mock)) || "") && /scale/.test(await rejects(X.exportFiles({ nodeIds: ["1:1"], scale: 99 }, mock)) || ""));
ok("fileNames length must match", /fileNames has/.test(await rejects(X.exportFiles({ nodeIds: ["1:1", "1:2"], fileNames: ["a"] }, mock)) || ""));
ok("no match is an error, not an empty success", /No frame/.test(await rejects(X.exportFiles({ namePattern: "Nope/*" }, mock)) || ""));
const many = { sendOperation: async (op) => op === "search_nodes" ? { results: Array.from({ length: 80 }, (_, i) => ({ id: "m:" + i, name: "Many/" + i, type: "FRAME" })) } : { base64: PNG.toString("base64"), width: 1, height: 1, nodeName: "x" } };
r = await X.exportFiles({ namePattern: "Many/*", outputDir: path.join(def, "many") }, many);
ok("a wide pattern is capped at 50 and says so", r.files.length === 50 && r.truncated === true && r.skipped === 30, `${r.files.length} ${r.truncated} ${r.skipped}`);

console.log("\n── bridge accepts large plugin results ──");
const bridge = await new BridgeServer().start();
const post = (bytes) => new Promise((resolve) => {
  const body = JSON.stringify({ id: "none", success: true, data: "x".repeat(bytes) });
  const rq = http.request({ hostname: "127.0.0.1", port: bridge.port, path: "/response", method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } },
    (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
  rq.on("error", () => resolve(0)); rq.end(body);
});
ok("a 12 MB result (was rejected at 5 MB) is accepted", (await post(12_000_000)) === 200);
bridge.stop();

process.chdir(os.tmpdir());                           // Windows cannot delete the current directory
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
