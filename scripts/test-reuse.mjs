#!/usr/bin/env node
/**
 * Reuse over redraw: clone (overrides, layer ids, component -> instance), instantiate
 * (layer ids, unmatched overrides) and create (warns when a component of that name exists).
 * Runs the real plugin handlers against a small mock of the Figma node tree.
 */
import { readFileSync } from "node:fs";
import { loadPlugin } from "./lib/load-plugin.mjs";

let failed = 0;
const ok = (label, cond, detail = "") => { console.log(cond ? "  ✓" : "  ✗", label, cond ? "" : detail); if (!cond) failed++; };

function world() {
  let seq = 100;
  const registry = new Map();
  const logs = [];
  const descendants = (n) => n.children.flatMap((c) => [c, ...descendants(c)]);
  function mk(type, name, props = {}) {
    const n = { id: props.id || `${++seq}:1`, type, name, children: [], parent: null, x: 0, y: 0, width: 100, height: 40, removed: false, ...props };
    n.appendChild = (c) => { if (c.parent) c.parent.children = c.parent.children.filter((k) => k !== c); c.parent = n; n.children.push(c); c.x = 0; c.y = 0; };  // Figma resets x/y on reparent
    n.findAll = (fn) => descendants(n).filter(fn);
    n.findOne = (fn) => descendants(n).find(fn) || null;
    n.findAllWithCriteria = ({ types }) => descendants(n).filter((d) => types.includes(d.type));
    n.resize = (w, h) => { n.width = w; n.height = h; };
    n.remove = () => { n.removed = true; if (n.parent) n.parent.children = n.parent.children.filter((k) => k !== n); };
    n.clone = () => copy(n, n.type);
    if (type === "COMPONENT") n.createInstance = () => copy(n, "INSTANCE");
    registry.set(n.id, n);
    return n;
  }
  function copy(src, type) {
    const c = mk(type, src.name, { x: src.x, y: src.y, width: src.width, height: src.height, characters: src.characters, fontName: src.fontName });
    src.children.forEach((k) => c.appendChild(copy(k, k.type)));
    return c;
  }
  const root = mk("DOCUMENT", "Doc", { id: "0:0" });
  const page = mk("PAGE", "Page 1", { id: "0:1" });
  root.appendChild(page);
  const font = { family: "Inter", style: "Regular" };

  const comp = mk("COMPONENT", "btn/primary");
  comp.appendChild(mk("TEXT", "Label", { characters: "Pay", fontName: font }));
  comp.appendChild(mk("RECTANGLE", "Bg"));
  page.appendChild(comp);

  const card = mk("FRAME", "Card");
  card.appendChild(mk("TEXT", "Title", { characters: "Old title", fontName: font }));
  card.appendChild(mk("TEXT", "Body", { characters: "x".repeat(200), fontName: font }));
  page.appendChild(card);

  const screen = mk("FRAME", "Screen A");
  page.appendChild(screen);

  const figma = {
    currentPage: page, root,
    getNodeByIdAsync: async (id) => registry.get(id) || null,
    loadAllPagesAsync: async () => {}, loadFontAsync: async () => {},
    ui: { postMessage: (m) => logs.push(m) },
    createFrame: () => mk("FRAME", "Frame"),
    createRectangle: () => mk("RECTANGLE", "Rectangle"),
    createComponentFromNode: (node) => { node.type = "COMPONENT"; node.createInstance = () => copy(node, "INSTANCE"); return node; },
  };
  return { sb: loadPlugin({ figma }), page, comp, card, screen, registry, logs, mk };
}

console.log("\n── clone: edit a copy in the same call ──");
{
  const w = world();
  const r = await w.sb.handlers.clone({ id: w.card.id, parentId: w.screen.id, x: 20, y: 30, name: "Card 2", overrides: { Title: { text: "New title" }, Nope: { text: "?" } } });
  ok("the copy is a new node under the requested parent", r.id !== w.card.id && r.parentId === w.screen.id && r.name === "Card 2");
  ok("position is applied after parenting (Figma resets it on reparent)", r.x === 20 && r.y === 30, `${r.x},${r.y}`);
  ok("the original is untouched", w.card.children[0].characters === "Old title");
  const title = r.layers.find((l) => l.name === "Title");
  ok("overrides edit the copy", title && title.text === "New title");
  ok("layer ids come back so the next call can modify them", r.layers.length === 2 && r.layers.every((l) => l.id && l.type));
  ok("long text in layers is shortened", r.layers.find((l) => l.name === "Body").text.length <= 81);
  ok("an override that matches no layer is reported, not ignored", JSON.stringify(r.unmatchedOverrides) === '["Nope"]' && /No layer named "Nope"/.test(r.note));
}

console.log("\n── clone: components ──");
{
  const w = world();
  let r = await w.sb.handlers.clone({ id: w.comp.id, parentId: w.screen.id, overrides: { Label: { text: "Confirm" } } });
  ok("cloning a component gives an INSTANCE, not another master", r.type === "INSTANCE" && /instance linked to the master/.test(r.note), JSON.stringify(r));
  ok("overrides apply to that instance", r.layers.find((l) => l.name === "Label").text === "Confirm");
  ok("no duplicate master was created", [...w.registry.values()].filter((n) => n.type === "COMPONENT").length === 1);
  r = await w.sb.handlers.clone({ id: w.comp.id, master: true });
  ok("master: true still duplicates the master", r.type === "COMPONENT");
}

console.log("\n── clone: bad parent ──");
{
  const w = world();
  const before = w.page.children.length;
  let msg = ""; try { await w.sb.handlers.clone({ id: w.card.id, parentId: "9:9" }); } catch (e) { msg = e.message; }
  ok("an unknown parent is an error", /not found/.test(msg), msg);
  ok("no stray copy is left on the canvas", w.page.children.length === before);
}

console.log("\n── instantiate ──");
{
  const w = world();
  const r = await w.sb.handlers.instantiate({ componentName: "btn/primary", parentId: w.screen.id, overrides: { Label: { text: "Go" }, Missing: { visible: false } } });
  ok("returns the instance with its layers", r.type === "INSTANCE" && r.layers.some((l) => l.name === "Label" && l.text === "Go"));
  ok("reports overrides that matched nothing", JSON.stringify(r.unmatchedOverrides) === '["Missing"]');
}

console.log("\n── create warns about redrawing a component ──");
{
  const w = world();
  let r = await w.sb.handlers.create({ type: "FRAME", name: "btn/primary", parentId: w.screen.id });
  ok("a frame named like an existing component carries a warning", Array.isArray(r.warnings) && /already exists/.test(r.warnings[0]) && r.warnings[0].includes(w.comp.id), JSON.stringify(r.warnings));
  ok("the warning tells the model what to call", /figma\.instantiate\(/.test(r.warnings[0]));
  ok("the warning also reaches the plugin log", w.logs.some((m) => m.type === "log" && /already exists/.test(m.message)));
  ok("matching ignores case", Array.isArray((await w.sb.handlers.create({ type: "FRAME", name: "BTN/Primary", parentId: w.screen.id })).warnings));
  r = await w.sb.handlers.create({ type: "FRAME", name: "Something new", parentId: w.screen.id });
  ok("an unrelated name has no warning", r.warnings === undefined);
  r = await w.sb.handlers.create({ type: "RECTANGLE", name: "btn/primary", parentId: w.screen.id });
  ok("only frames and groups are checked", r.warnings === undefined);
  r = await w.sb.handlers.create({ type: "FRAME", name: "btn/primary", parentId: w.comp.id });
  ok("building parts inside a component master is not a redraw", r.warnings === undefined);
}

console.log("\n── a component made during the same session is noticed ──");
{
  const w = world();
  const first = await w.sb.handlers.create({ type: "FRAME", name: "nav/bar", parentId: w.screen.id });
  ok("before it is a component there is nothing to warn about", first.warnings === undefined);
  await w.sb.handlers.createComponent({ nodeId: first.id, name: "nav/bar" });
  const again = await w.sb.handlers.create({ type: "FRAME", name: "nav/bar", parentId: w.screen.id });
  ok("right after createComponent, drawing it again warns (cache invalidated)", Array.isArray(again.warnings), JSON.stringify(again));
}

console.log("\n── docs and wiring ──");
const rules = readFileSync(new URL("../server/docs/rules.md", import.meta.url), "utf8");
ok("rules no longer tell models to clone a component for instances", !/figma\.clone\(\{ id: componentId \}\) for instances/.test(rules) && !/figma\.clone\(\{ id: navComp\.id/.test(rules));
ok("rules point at instantiate for components", /figma\.instantiate\(/.test(rules));
ok("reuse helpers are part of the plugin build", /applyLayerOverrides/.test(readFileSync(new URL("../plugin/code.js", import.meta.url), "utf8")));

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
