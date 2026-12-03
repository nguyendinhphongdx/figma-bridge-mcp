#!/usr/bin/env node
/**
 * documentAccess "dynamic-page": the synchronous node.mainComponent THROWS. get_design and the
 * other readers must resolve instances through getMainComponentAsync, or every instance comes
 * out with no component name (design-system export then had instance.ref = null for all of them).
 */
import { loadPlugin } from "./lib/load-plugin.mjs";

let failed = 0;
const ok = (label, cond, detail = "") => { console.log(cond ? "  ✓" : "  ✗", label, cond ? "" : detail); if (!cond) failed++; };

const nodes = new Map();
const mk = (type, name, id, extra = {}) => { const n = Object.assign({ id, type, name, children: [], parent: null, visible: true, x: 0, y: 0, width: 10, height: 10 }, extra); nodes.set(id, n); return n; };
const page = mk("PAGE", "Page 1", "0:1");
const set = mk("COMPONENT_SET", "button", "1:1");
const variant = mk("COMPONENT", "size=sm", "1:2", { parent: set, key: "k1" });
set.children.push(variant);
const lone = mk("COMPONENT", "icon/x", "1:3", { parent: page });

// An instance as Figma serves it under dynamic-page: the sync getter throws.
function asyncOnlyInstance(id, name, main) {
  const n = mk("INSTANCE", name, id, { componentProperties: { "label#1:0": { type: "TEXT", value: "Hi" } } });
  Object.defineProperty(n, "mainComponent", { get() { throw new Error("Cannot call with documentAccess: dynamic-page. Use getMainComponentAsync instead."); } });
  n.getMainComponentAsync = async () => main;
  return n;
}
const frame = mk("FRAME", "Screen", "2:1", { parent: page });
const i1 = asyncOnlyInstance("3:1", "btn", variant); i1.parent = frame;
const i2 = asyncOnlyInstance("3:2", "icon", lone); i2.parent = frame;
const external = asyncOnlyInstance("3:3", "lib", null); external.parent = frame;     // a component we cannot read
frame.children.push(i1, i2, external);
page.children.push(frame, set, lone);
page.findOne = (fn) => { const all = [...nodes.values()]; return all.find(fn) || null; };

const figma = { currentPage: page, root: { id: "0:0", children: [page] }, getNodeByIdAsync: async (id) => nodes.get(id) || null,
  loadAllPagesAsync: async () => {}, variables: {}, ui: { postMessage() {}, onmessage: null } };
const sb = loadPlugin({ figma });

console.log("\n── get_design on dynamic-page ──");
const res = await sb.handlers.get_design({ id: "2:1", depth: 4 });
const tree = res.tree || res;
const byName = Object.fromEntries(tree.children.map((c) => [c.name, c]));
ok("an instance of a variant names its component and its set", byName.btn.componentName === "size=sm" && byName.btn.componentSetName === "button", JSON.stringify(byName.btn));
ok("an instance of a lone component names it, with no set", byName.icon.componentName === "icon/x" && byName.icon.componentSetName === undefined, JSON.stringify(byName.icon));
ok("an instance whose component cannot be read is marked, not silently nameless", byName.lib.componentUnresolved === true && byName.lib.componentName === undefined, JSON.stringify(byName.lib));

console.log("\n── get_component_map ──");
const map = await sb.handlers.get_component_map({ id: "2:1" });
const mapped = (map.instances || map.components || []).find((e) => e.name === "btn");
ok("get_component_map also resolves it", !!mapped && mapped.componentSetName === "button", JSON.stringify(map).slice(0, 300));

console.log("\n── setComponentProperties on an instance of a variant ──");
{
  // Figma throws if you ask a variant for its property definitions; they live on the set.
  set.componentPropertyDefinitions = { "label#1:0": { type: "TEXT", defaultValue: "Label" } };
  Object.defineProperty(variant, "componentPropertyDefinitions", { get() { throw new Error("Can only get component property definitions of a component set or non-variant component"); } });
  let sent = null;
  i1.setProperties = (p) => { sent = p; };
  const r = await sb.handlers.setComponentProperties({ id: "3:1", properties: { label: "Hi there" } });
  ok("a bare property name resolves against the set's definitions", sent && sent["label#1:0"] === "Hi there", JSON.stringify([sent, r]));
  let msg = "";
  try { await sb.handlers.setComponentProperties({ id: "3:1", properties: { nope: "x" } }); } catch (e) { msg = e.message; }
  ok("an unknown name lists the available ones instead of crashing on the variant", /label/.test(msg), msg);
}

console.log(failed ? "\n" + failed + " FAILED" : "\nall passed");
process.exit(failed ? 1 : 0);
