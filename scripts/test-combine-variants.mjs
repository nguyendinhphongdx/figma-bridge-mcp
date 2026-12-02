#!/usr/bin/env node
/** combineVariants (plugin handler) and the set name that get_design now reports for instances. */
import { loadPlugin } from "./lib/load-plugin.mjs";
import { ALL_OPS, WRITE_OPS } from "../server/allowed-ops.js";

let failed = 0;
const ok = (label, cond, detail = "") => { console.log(cond ? "  ✓" : "  ✗", label, cond ? "" : detail); if (!cond) failed++; };
const rejects = async (p) => { try { await p; return null; } catch (e) { return e.message; } };

const nodes = new Map();
const mk = (type, name, id) => { const n = { id, type, name, children: [], parent: null }; nodes.set(id, n); return n; };
const page = mk("PAGE", "Page 1", "0:1");
const a = mk("COMPONENT", "size=sm", "1:1"), b = mk("COMPONENT", "size=lg", "1:2"), frame = mk("FRAME", "not a component", "1:3");
for (const n of [a, b, frame]) { n.parent = page; page.children.push(n); }
page.findOne = (fn) => page.children.find(fn) || null;   // findNodeByIdAsync falls back to a scan

let combined = null;
const figma = {
  currentPage: page, root: { id: "0:0", children: [page] },
  getNodeByIdAsync: async (id) => nodes.get(id) || null,
  combineAsVariants(list, parent) {
    const set = mk("COMPONENT_SET", "Component 1", "2:1");
    set.key = "k"; set.parent = parent;
    for (const c of list) { c.parent = set; parent.children = parent.children.filter((x) => x !== c); set.children.push(c); }
    parent.children.push(set); combined = list.map((c) => c.id);
    return set;
  },
};
const sb = loadPlugin({ figma });

console.log("\n── combineVariants ──");
const r = await sb.handlers.combineVariants({ ids: ["1:1", "1:2"], name: "button" });
ok("merges the components into one named set", r.name === "button" && r.id === "2:1" && r.variants.length === 2 && eq(combined, ["1:1", "1:2"]));
ok("the variants keep their property names", r.variants.map((v) => v.name).join() === "size=sm,size=lg");
ok("a frame is refused with a hint", /needs COMPONENT nodes.*createComponent/.test(await rejects(sb.handlers.combineVariants({ ids: ["1:3"] })) || ""));
const unk = await rejects(sb.handlers.combineVariants({ ids: ["9:9"] })); ok("an unknown id is refused", /Node not found/.test(unk || ""), String(unk));
ok("no ids is refused", /needs ids/.test(await rejects(sb.handlers.combineVariants({})) || ""));
function eq(x, y) { return JSON.stringify(x) === JSON.stringify(y); }

console.log("\n── allowlist ──");
ok("combineVariants is an allowed write operation", WRITE_OPS.includes("combineVariants") && ALL_OPS.includes("combineVariants"));

console.log("\n── instance reports its set ──");
{
  const set = { type: "COMPONENT_SET", name: "button" };
  const inst = { id: "3:1", name: "btn", type: "INSTANCE", visible: true, mainComponent: { name: "size=sm", id: "1:1", parent: set }, children: [] };
  const lone = { id: "3:2", name: "icon", type: "INSTANCE", visible: true, mainComponent: { name: "icon/x", id: "1:9", parent: page }, children: [] };
  const t = sb.extractDesignTree(inst, 0, 3, "full", true), t2 = sb.extractDesignTree(lone, 0, 3, "full", true);
  ok("an instance of a variant names its set", t.componentSetName === "button" && t.componentName === "size=sm", JSON.stringify(t));
  ok("an instance of a lone component has no set name", t2.componentSetName === undefined && t2.componentName === "icon/x");
}

console.log(failed ? "\n" + failed + " FAILED" : "\nall passed");
process.exit(failed ? 1 : 0);
