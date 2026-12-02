#!/usr/bin/env node
/**
 * Sections, reparenting, page management, auto-layout sizing, wrap, dash patterns,
 * and the one-shot retry for slow screenshots. Runs the real plugin handlers against
 * a mock Figma node tree that, like Figma, hugs the content when auto-layout is turned
 * on and resets x/y when a node changes parent.
 */
import { readFileSync } from "node:fs";
import { loadPlugin } from "./lib/load-plugin.mjs";
import { sendReadWithRetry } from "../server/read-retry.js";
import { ALL_OPS, READ_OPS, WRITE_OPS } from "../server/allowed-ops.js";

let failed = 0;
const ok = (label, cond, detail = "") => { console.log(cond ? "  ✓" : "  ✗", label, cond ? "" : detail); if (!cond) failed++; };
const rejects = async (p) => { try { await p; return null; } catch (e) { return e.message; } };

function world() {
  let seq = 100;
  const registry = new Map();
  const descendants = (n) => n.children.flatMap((c) => [c, ...descendants(c)]);

  function mk(type, name, props = {}) {
    const n = { id: props.id || `${++seq}:1`, type, name, children: [], parent: null, x: 0, y: 0, width: 100, height: 100, removed: false, ...props };
    n.appendChild = (c) => { if (c.parent) c.parent.children = c.parent.children.filter((k) => k !== c); c.parent = n; n.children.push(c); c.x = 0; c.y = 0; };  // Figma resets x/y on reparent
    n.insertChild = (i, c) => { if (c.parent) c.parent.children = c.parent.children.filter((k) => k !== c); c.parent = n; n.children.splice(i, 0, c); if (type !== "DOCUMENT") { c.x = 0; c.y = 0; } };
    n.findAll = (fn) => descendants(n).filter(fn);
    n.findOne = (fn) => descendants(n).find(fn) || null;
    n.findAllWithCriteria = ({ types }) => descendants(n).filter((d) => types.includes(d.type));
    n.remove = () => { n.removed = true; if (n.parent) n.parent.children = n.parent.children.filter((k) => k !== n); };
    n.resize = (w, h) => { n.width = w; n.height = h; if ("primaryAxisSizingMode" in n) { n._pam = "FIXED"; n._cam = "FIXED"; } };
    n.resizeWithoutConstraints = (w, h) => { n.width = w; n.height = h; };
    n.clone = () => { const c = mk(n.type, n.name, { width: n.width, height: n.height }); return c; };
    if (type !== "PAGE" && type !== "DOCUMENT") {
      Object.defineProperty(n, "absoluteTransform", { get: () => { let x = 0, y = 0; for (let p = n; p && p.type !== "PAGE" && p.type !== "DOCUMENT"; p = p.parent) { x += p.x; y += p.y; } return [[1, 0, x], [0, 1, y]]; } });
    }
    registry.set(n.id, n);
    return n;
  }

  // A frame that behaves like Figma's when auto-layout is switched on: it hugs its
  // content (here 10px) on both axes, and a FIXED mode does not bring the size back.
  function autoFrame(name = "Frame") {
    const n = mk("FRAME", name);
    n._mode = "NONE"; n._pam = "FIXED"; n._cam = "FIXED";
    const hug = (axis) => {
      const horizontal = n._mode === "HORIZONTAL";
      const isWidth = axis === "primary" ? horizontal : !horizontal;
      if (isWidth) n.width = 10; else n.height = 10;
    };
    Object.defineProperty(n, "layoutMode", { enumerable: true, get: () => n._mode, set: (v) => {
      const was = n._mode; n._mode = v;
      if (was === "NONE" && v !== "NONE") { n._pam = "AUTO"; n._cam = "AUTO"; hug("primary"); hug("counter"); }
    } });
    Object.defineProperty(n, "primaryAxisSizingMode", { enumerable: true, get: () => n._pam, set: (v) => { n._pam = v; if (v === "AUTO") hug("primary"); } });
    Object.defineProperty(n, "counterAxisSizingMode", { enumerable: true, get: () => n._cam, set: (v) => { n._cam = v; if (v === "AUTO") hug("counter"); } });
    return n;
  }

  const root = mk("DOCUMENT", "Doc", { id: "0:0" });
  const page = mk("PAGE", "Page 1", { id: "0:1" });
  root.appendChild(page);
  let current = page;
  const logs = [];
  const figma = {
    get currentPage() { return current; }, root,
    getNodeByIdAsync: async (id) => registry.get(id) || null,
    loadAllPagesAsync: async () => {}, loadFontAsync: async () => {},
    setCurrentPageAsync: async (p) => { current = p; },
    ui: { postMessage: (m) => logs.push(m) },
    // Figma puts every new node on the current page until it is moved.
    createFrame: () => { const n = autoFrame(); current.appendChild(n); return n; },
    createRectangle: () => { const n = mk("RECTANGLE", "Rectangle"); current.appendChild(n); return n; },
    createSection: () => { const n = mk("SECTION", "Section", { fills: [{ type: "SOLID", color: { r: 0.87, g: 0.87, b: 0.87 } }] }); current.appendChild(n); return n; },
    createPage: () => { const p = mk("PAGE", "Page"); p.backgrounds = [{ type: "SOLID", color: { r: 0.96, g: 0.96, b: 0.96 } }]; root.appendChild(p); return p; },
  };
  page.backgrounds = [{ type: "SOLID", color: { r: 0.96, g: 0.96, b: 0.96 } }];
  return { sb: loadPlugin({ figma }), figma, page, root, registry, mk, autoFrame, logs, setCurrent: (p) => { current = p; } };
}

console.log("\n── SECTION ──");
{
  const w = world();
  let r = await w.sb.handlers.create({ type: "SECTION", name: "Flow A", x: 100, y: 50, width: 1200, height: 800, fill: "#FFFFFF" });
  ok("create SECTION returns a SECTION of the requested size", r.type === "SECTION" && r.width === 1200 && r.height === 800 && r.name === "Flow A", JSON.stringify(r));
  const node = w.registry.get(r.id);
  ok("the section is placed at x/y on the page", r.x === 100 && r.y === 50 && node.parent === w.page);
  ok("fill is applied when given", node.fills[0].color.r === 1);
  r = await w.sb.handlers.create({ type: "SECTION", name: "Default" });
  ok("a section without a fill keeps Figma's default", w.registry.get(r.id).fills[0].color.r < 0.9 && r.width === 800 && r.height === 600);
  const frame = await w.sb.handlers.create({ type: "FRAME", name: "Screen", parentId: r.id, x: 20, y: 30, width: 300, height: 200 });
  ok("a frame can be created inside a section", frame.parentId === r.id && frame.x === 20 && frame.y === 30, JSON.stringify(frame));
  ok("a SECTION inside a frame is refused with a clear message", /only be created on a page/.test(await rejects(w.sb.handlers.create({ type: "SECTION", parentId: frame.id })) || ""));
}

console.log("\n── fitSection ──");
{
  const w = world();
  const s = await w.sb.handlers.create({ type: "SECTION", name: "S", x: 1000, y: 1000, width: 100, height: 100 });
  const sec = w.registry.get(s.id);
  const a = w.mk("FRAME", "A", { x: 50, y: 60, width: 200, height: 100 });
  const b = w.mk("FRAME", "B", { x: 400, y: 300, width: 100, height: 100 });
  sec.appendChild(a); sec.appendChild(b); a.x = 50; a.y = 60; b.x = 400; b.y = 300;
  const absA = a.absoluteTransform[0][2], absB = b.absoluteTransform[1][2];
  const r = await w.sb.handlers.fitSection({ id: s.id, padding: 40 });
  ok("the section hugs its children plus padding", sec.width === 530 && sec.height === 420 && r.padding === 40 && r.children === 2, `${sec.width}x${sec.height}`);
  ok("children are exactly `padding` from the edge", a.x === 40 && a.y === 40, `${a.x},${a.y}`);
  ok("children do not move on the canvas", a.absoluteTransform[0][2] === absA && b.absoluteTransform[1][2] === absB);
  ok("the section origin moved instead", sec.x === 1010 && sec.y === 1020, `${sec.x},${sec.y}`);
  ok("a non-section is refused", /not a SECTION/.test(await rejects(w.sb.handlers.fitSection({ id: a.id })) || ""));
  const empty = await w.sb.handlers.create({ type: "SECTION" });
  ok("an empty section is refused", /no children/.test(await rejects(w.sb.handlers.fitSection({ id: empty.id })) || ""));
}

console.log("\n── reparent ──");
{
  const w = world();
  const s = await w.sb.handlers.create({ type: "SECTION", name: "S", x: 100, y: 100, width: 1000, height: 800 });
  const f1 = w.mk("FRAME", "F1", { id: "f1:1" }); w.page.appendChild(f1); f1.x = 500; f1.y = 200;
  const f2 = w.mk("FRAME", "F2", { id: "f2:1" }); w.page.appendChild(f2); f2.x = 700; f2.y = 300;
  const r = await w.sb.handlers.reparent({ ids: ["f1:1", "f2:1"], parentId: s.id });
  ok("nodes move under the new parent and keep their ids", r.moved.length === 2 && r.moved[0].id === "f1:1" && f1.parent === w.registry.get(s.id));
  ok("they stay where they were on the canvas (x/y recomputed)", f1.x === 400 && f1.y === 100 && f1.absoluteTransform[0][2] === 500 && f2.absoluteTransform[1][2] === 300, `${f1.x},${f1.y}`);
  const f3 = w.mk("FRAME", "F3", { id: "f3:1" }); w.page.appendChild(f3); f3.x = 900; f3.y = 900;
  await w.sb.handlers.reparent({ id: "f3:1", parentId: s.id, keepPosition: false });
  ok("keepPosition:false leaves Figma's own result", f3.x === 0 && f3.y === 0);
  const back = await w.sb.handlers.reparent({ ids: ["f1:1"], parentId: w.page.id });
  ok("a node can go back to the page keeping its place", back.moved.length === 1 && f1.parent === w.page && f1.x === 500 && f1.y === 200, `${f1.x},${f1.y}`);
  const host = w.mk("FRAME", "Host", { id: "h:1" }); w.page.appendChild(host);
  const loop = await w.sb.handlers.reparent({ ids: [s.id], parentId: "h:1" });
  ok("a section cannot go inside a frame", loop.moved.length === 0 && /only sit on a page/.test(loop.errors[0].error), JSON.stringify(loop.errors));
  const inner = await w.sb.handlers.reparent({ ids: [s.id], parentId: "f2:1" });
  ok("a node cannot be moved into its own descendant", inner.moved.length === 0 && /descendant/.test(inner.errors[0].error));
  const self = await w.sb.handlers.reparent({ ids: ["f2:1"], parentId: "f2:1" });
  ok("a node cannot be moved into itself", self.moved.length === 0 && /itself/.test(self.errors[0].error));
  const miss = await w.sb.handlers.reparent({ ids: ["nope"], parentId: s.id });
  ok("an unknown node is reported, not fatal", miss.errors[0].error === "Node not found");
  ok("an unknown parent is an error", /parent not found/.test(await rejects(w.sb.handlers.reparent({ ids: ["f1:1"], parentId: "9:9" })) || ""));
  const af = w.autoFrame("Row"); w.page.appendChild(af); af.layoutMode = "HORIZONTAL";
  const n = await w.sb.handlers.reparent({ ids: ["f2:1"], parentId: af.id });
  ok("moving into auto-layout says it owns the position", /auto-layout/.test(n.note || ""));
}

console.log("\n── pages ──");
{
  const w = world();
  const p2 = w.figma.createPage(); p2.name = "Scratch";
  const p3 = w.figma.createPage(); p3.name = "Other";
  let r = await w.sb.handlers.deletePage({ name: "Scratch" });
  ok("an empty page is deleted without force", r.deleted === true && !w.root.children.includes(p2));
  const full = w.figma.createPage(); full.name = "Full"; full.appendChild(w.mk("FRAME", "X"));
  r = await w.sb.handlers.deletePage({ name: "Full" });
  ok("a page with content is protected", r.deleted === false && r.blocked === "has-content" && r.childCount === 1 && w.root.children.includes(full));
  r = await w.sb.handlers.deletePage({ name: "Full", force: true });
  ok("force:true deletes it", r.deleted === true && !w.root.children.includes(full));
  const comp = w.figma.createPage(); comp.name = "Lib"; comp.appendChild(w.mk("COMPONENT", "btn"));
  r = await w.sb.handlers.deletePage({ name: "Lib" });
  ok("a page holding component masters is protected too", r.deleted === false && r.blocked === "contains-components");
  await w.sb.handlers.deletePage({ name: "Lib", force: true });
  w.setCurrent(p3);
  r = await w.sb.handlers.deletePage({ name: "Other" });
  ok("deleting the page being viewed switches away first", r.deleted === true && r.switchedTo === "Page 1" && w.figma.currentPage === w.page, JSON.stringify(r));
  ok("the last page cannot be deleted", /only page/.test(await rejects(w.sb.handlers.deletePage({ name: "Page 1" })) || ""));
  ok("an unknown page lists the real ones", /Available: Page 1/.test(await rejects(w.sb.handlers.deletePage({ name: "Nope" })) || ""));

  const q = w.figma.createPage(); q.name = "Draft";
  r = await w.sb.handlers.renamePage({ name: "Draft", newName: "BA Mockups" });
  ok("renamePage renames and reports the old name", r.name === "BA Mockups" && r.previousName === "Draft" && q.name === "BA Mockups");
  ok("renamePage needs a name", /newName/.test(await rejects(w.sb.handlers.renamePage({ name: "BA Mockups", newName: " " })) || ""));
  r = await w.sb.handlers.movePage({ name: "BA Mockups", index: 0 });
  ok("movePage reorders", r.index === 0 && r.order[0] === "BA Mockups" && w.root.children[0] === q, JSON.stringify(r.order));
  r = await w.sb.handlers.movePage({ name: "BA Mockups", index: 99 });
  ok("an out-of-range index is clamped to the end", r.index === w.root.children.length - 1);

  let bg = await w.sb.handlers.getPageBackground({});
  ok("getPageBackground reads the current page", bg.name === "Page 1" && /^#f5f5f5$/i.test(bg.hex), JSON.stringify(bg));
  bg = await w.sb.handlers.setPageBackground({ name: "BA Mockups", color: "#FFFFFF" });
  ok("setPageBackground sets a named page", bg.hex === "#ffffff" && /^#ffffff$/i.test((await w.sb.handlers.getPageBackground({ name: "BA Mockups" })).hex));
  ok("setPageBackground rejects a bad colour", /Invalid color value/.test(await rejects(w.sb.handlers.setPageBackground({ color: "white-ish" })) || ""));
  ok("setPageBackground needs a colour at all", /pass `color`/.test(await rejects(w.sb.handlers.setPageBackground({})) || ""));
  ok("a CSS colour name works", (await w.sb.handlers.setPageBackground({ color: "white" })).hex === "#ffffff");
}

console.log("\n── auto-layout keeps the size you asked for ──");
{
  const w = world();
  let r = await w.sb.handlers.create({ type: "FRAME", name: "Dialog", layoutMode: "VERTICAL", width: 640 });
  let n = w.registry.get(r.id);
  ok("VERTICAL with only a width keeps the width (was 640 -> 360)", n.width === 640, `width=${n.width}`);
  ok("...and hugs the height", n.primaryAxisSizingMode === "AUTO" && n.counterAxisSizingMode === "FIXED", `${n.primaryAxisSizingMode}/${n.counterAxisSizingMode}`);
  r = await w.sb.handlers.create({ type: "FRAME", name: "Col", layoutMode: "VERTICAL", width: 448, height: 300, primaryAxisSizingMode: "FIXED" });
  n = w.registry.get(r.id);
  ok("an explicit FIXED size is kept in full", n.width === 448 && n.height === 300 && n.primaryAxisSizingMode === "FIXED", `${n.width}x${n.height}`);
  r = await w.sb.handlers.create({ type: "FRAME", name: "Row", layoutMode: "HORIZONTAL", width: 300, height: 50 });
  n = w.registry.get(r.id);
  ok("HORIZONTAL with both sizes keeps both", n.width === 300 && n.height === 50);
  r = await w.sb.handlers.create({ type: "FRAME", name: "RowW", layoutMode: "HORIZONTAL", width: 300 });
  n = w.registry.get(r.id);
  ok("HORIZONTAL with only a width: width fixed, height hugs", n.width === 300 && n.primaryAxisSizingMode === "FIXED" && n.counterAxisSizingMode === "AUTO");
  r = await w.sb.handlers.create({ type: "FRAME", name: "Hug", layoutMode: "VERTICAL" });
  n = w.registry.get(r.id);
  ok("no size at all still hugs on both axes", n.primaryAxisSizingMode === "AUTO" && n.counterAxisSizingMode === "AUTO");
  const plain = w.mk("FRAME", "Plain", { width: 100, height: 100 }); plain._mode = "NONE"; w.page.appendChild(plain);
  const af = w.autoFrame("Mod"); w.page.appendChild(af);
  await w.sb.handlers.modify({ id: af.id, layoutMode: "VERTICAL", width: 500, height: 400 });
  ok("modify: turning auto-layout on keeps the size given in the same call", af.width === 500 && af.height === 400, `${af.width}x${af.height}`);
}

console.log("\n── wrap and dashes ──");
{
  const w = world();
  let r = await w.sb.handlers.create({ type: "FRAME", name: "Chips", layoutMode: "HORIZONTAL", layoutWrap: "WRAP", itemSpacing: 8, counterAxisSpacing: 12, width: 300 });
  let n = w.registry.get(r.id);
  ok("layoutWrap and counterAxisSpacing are applied", n.layoutWrap === "WRAP" && n.counterAxisSpacing === 12 && n.itemSpacing === 8);
  ok("WRAP on a VERTICAL frame is a clear error", /needs layoutMode "HORIZONTAL"/.test(await rejects(w.sb.handlers.create({ type: "FRAME", layoutMode: "VERTICAL", layoutWrap: "WRAP" })) || ""));
  r = await w.sb.handlers.create({ type: "FRAME", name: "Box", stroke: "#000000", dashPattern: [6, 4] });
  ok("create accepts dashPattern (it was silently ignored)", JSON.stringify(w.registry.get(r.id).dashPattern) === "[6,4]");
  r = await w.sb.handlers.create({ type: "FRAME", name: "Box2", stroke: "#000000", strokeDashPattern: [2, 2] });
  ok("strokeDashPattern still works", JSON.stringify(w.registry.get(r.id).dashPattern) === "[2,2]");
  const m = w.autoFrame("M"); m.dashPattern = []; w.page.appendChild(m);
  await w.sb.handlers.modify({ id: m.id, dashPattern: [8, 3] });
  ok("modify sets the pattern without a stroke colour", JSON.stringify(m.dashPattern) === "[8,3]");
  await w.sb.handlers.modify({ id: n.id, layoutWrap: "NO_WRAP" });
  ok("modify can switch wrapping off", n.layoutWrap === "NO_WRAP");
}

console.log("\n── slow screenshots retry once ──");
{
  const calls = [];
  const timeout = () => new Error('Operation "screenshot" timed out after 90000ms');
  let attempt = 0;
  const bridge = { sendOperation: async (op, p) => { calls.push({ op, p }); if (++attempt === 1) throw timeout(); return { dataUrl: "data:image/png;base64,AA==" }; } };
  const r = await sendReadWithRetry(bridge, "screenshot", { id: "1:1", scale: 2 }, "S");
  ok("a timed-out screenshot is retried at half the scale", calls.length === 2 && calls[1].p.scale === 1 && r.data.dataUrl && /retry at scale 1/.test(r.note), JSON.stringify(calls.map((c) => c.p)));
  ok("the caller's params are not mutated", calls[0].p.scale === 2);
  attempt = 0; calls.length = 0;
  await sendReadWithRetry(bridge, "export_svg", { id: "1:1" }, "S");
  ok("svg is retried without inventing a scale", calls.length === 2 && calls[1].p.scale === undefined);
  const boom = { sendOperation: async () => { throw new Error("Node not found"); } };
  ok("other errors are not retried", (await rejects(sendReadWithRetry(boom, "screenshot", {}, "S"))) === "Node not found");
  let n = 0; const counting = { sendOperation: async () => { n++; throw timeout(); } };
  const msg = await rejects(sendReadWithRetry(counting, "screenshot", { scale: 1 }, "S"));
  ok("a second timeout stops and explains what to try", n === 2 && /retried at scale 0\.5/.test(msg) && /child frame/.test(msg), msg);
  n = 0; const w2 = { sendOperation: async () => { n++; throw new Error('Operation "get_design" timed out after 60000ms'); } };
  await rejects(sendReadWithRetry(w2, "get_design", {}, "S"));
  ok("only the render operations are retried", n === 1);
}

console.log("\n── wiring ──");
const NEW_WRITE = ["deletePage", "renamePage", "movePage", "setPageBackground", "reparent", "fitSection"];
ok("new write operations are on the allowlist", NEW_WRITE.every((o) => WRITE_OPS.includes(o)));
ok("getPageBackground is a read operation", READ_OPS.includes("getPageBackground") && ALL_OPS.includes("getPageBackground"));
const defs = readFileSync(new URL("../server/tool-definitions.js", import.meta.url), "utf8");
ok("figma_read lists getPageBackground", /"getPageBackground"/.test(defs));
ok("the plugin UI counts getPageBackground as a read", /READ_OPS = \[[^\]]*"getPageBackground"/.test(readFileSync(new URL("../plugin/ui.html", import.meta.url), "utf8")));
const built = readFileSync(new URL("../plugin/code.js", import.meta.url), "utf8");
ok("the built plugin has the new handlers", ["handlers.reparent", "handlers.fitSection", "handlers.deletePage", "buildSection"].every((s) => built.includes(s)));

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
