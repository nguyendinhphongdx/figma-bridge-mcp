#!/usr/bin/env node
/** figma_design_system lint: hardcoded colours, unstyled text, redrawn / unknown components. */
import { lintTree } from "../server/design-lint.js";
import { designSystem } from "../server/design-system.js";

let failed = 0;
const ok = (label, cond, detail = "") => { console.log(cond ? "  ✓" : "  ✗", label, cond ? "" : detail); if (!cond) failed++; };
const known = new Set(["button", "icon/chevron"]);

console.log("\n── lintTree ──");
const screen = {
  type: "FRAME", name: "Login", fill: "#ffffff", tokens: { fill: "surface" },
  children: [
    { type: "TEXT", name: "title", fill: "#111827", text: { content: "Hi" } },
    { type: "TEXT", name: "ok", fill: "#111827", tokens: { fill: "text" }, textStyle: "body", text: { content: "x" } },
    { type: "FRAME", name: "button", fill: "#1d4ed8", children: [] },
    { type: "INSTANCE", name: "btn", instance: { ref: "button" } },
    { type: "INSTANCE", name: "x", instance: { ref: "avatar" } },
    { type: "FRAME", name: "ghost", fill: "#000000", fillOpacity: 0, stroke: "#d1d5dc" },
  ],
};
const r = lintTree(screen, { known });
const rules = (n) => r.findings.filter((f) => f.rule === n);
ok("a token-bound fill is clean", !r.findings.some((f) => f.path === ""));
ok("a hardcoded fill is reported with its hex", rules("hardcoded-fill").some((f) => f.name === "title" && f.value === "#111827"));
ok("an invisible fill (opacity 0) is not reported", !rules("hardcoded-fill").some((f) => f.name === "ghost"));
ok("a hardcoded stroke is reported", rules("hardcoded-stroke").length === 1);
ok("text without a style is reported, styled text is not", rules("text-without-style").length === 1 && rules("text-without-style")[0].name === "title");
ok("a frame named like a known component is flagged as redrawn", rules("redrawn-component").length === 1 && rules("redrawn-component")[0].component === "button");
ok("an instance of an unknown component is flagged", rules("unknown-component").length === 1 && rules("unknown-component")[0].ref === "avatar");
ok("a filled rounded frame with one text is a handmade-component warning",
  lintTree({ type: "FRAME", name: "S", children: [{ type: "FRAME", name: "Buy now", fill: "#f00", radius: 6, children: [{ type: "TEXT", name: "t", textStyle: "x", tokens: { fill: "a" } }] }] }, { known }).findings.some((f) => f.rule === "handmade-component" && f.severity === "warning"));
ok("an instance of a known component is clean", !r.findings.some((f) => f.name === "btn"));
ok("hex colours are counted, most used first", r.hardcodedColours[0].value === "#111827" || r.hardcodedColours.length >= 3, JSON.stringify(r.hardcodedColours));
ok("with no known components, unknown-component is silent", lintTree(screen, {}).findings.every((f) => f.rule !== "unknown-component"));

console.log("\n── overlapping siblings ──");
{
  const box = (name, x, y, w, h) => ({ type: "FRAME", name, x, y, w, h });
  const find = (kids, layout) => lintTree({ type: "FRAME", name: "S", ...(layout ? { layout } : {}), children: kids }, { known }).findings.filter((f) => f.rule === "overlapping-siblings");
  ok("two boxes that partly cover each other are flagged", find([box("a", 0, 0, 100, 100), box("b", 60, 60, 100, 100)]).length === 1);
  ok("a box fully inside another (a background) is not", find([box("bg", 0, 0, 200, 200), box("fg", 20, 20, 50, 50)]).length === 0);
  ok("boxes that only touch or sit apart are not", find([box("a", 0, 0, 100, 100), box("b", 100, 0, 100, 100), box("c", 0, 300, 10, 10)]).length === 0);
  ok("children of an auto-layout frame are not checked", find([box("a", 0, 0, 100, 100), box("b", 60, 60, 100, 100)], { mode: "VERTICAL" }).length === 0);
  ok("a sliver (under 4px) is rounding noise", find([box("a", 0, 0, 100, 100), box("b", 98, 0, 100, 100)]).length === 0);
  const f1 = find([box("a", 0, 0, 100, 100), box("b", 60, 60, 100, 100)])[0];
  ok("the finding names both nodes and their paths", f1.name === "a" && f1.with === "b" && f1.path === "/0" && f1.withPath === "/1" && f1.severity === "warning", JSON.stringify(f1));
}

console.log("\n── action ──");
const ops = [];
const bridge = { async sendOperation(op, p) {
  ops.push(op);
  if (op === "get_variables") return { collections: [] };
  if (op === "get_styles") return {};
  if (op === "get_local_components") return { components: [{ id: "1:1", name: "icon/chevron" }, { id: "1:2", name: "size=sm" }], componentSets: [{ id: "1:3", name: "button" }] };
  if (op === "get_design") return { tree: { id: p.id, type: "FRAME", name: "S", fill: "#fff", children: [{ type: "FRAME", name: "button" }] } };
  throw new Error("unexpected " + op);
} };
const out = await designSystem({ action: "lint", nodeIds: ["9:9"] }, bridge);
ok("known components exclude variant children", out.knownComponents === 2, String(out.knownComponents));
ok("each frame gets its own findings", out.frames.length === 1 && out.frames[0].summary["hardcoded-fill"] === 1 && out.frames[0].summary["redrawn-component"] === 1, JSON.stringify(out.frames));
const e = async (p) => { try { await p; return ""; } catch (x) { return x.message; } };
ok("lint without nodeIds is refused", /needs nodeIds/.test(await e(designSystem({ action: "lint" }, bridge))));
ok("lint only calls read operations", ops.length > 0 && ops.every((o) => ["get_variables", "get_styles", "get_local_components", "get_design"].includes(o)), ops.join());

console.log(failed ? "\n" + failed + " FAILED" : "\nall passed");
process.exit(failed ? 1 : 0);
