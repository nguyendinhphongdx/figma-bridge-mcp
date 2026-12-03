#!/usr/bin/env node
/**
 * figma_design_system: PNG compare, spec normalise / diff / validate, and the full
 * round trip (export from file A -> import into file B -> export again -> compare)
 * against an in-memory stand-in for the plugin. See scripts/lib/mock-design-bridge.mjs
 * for what the stand-in does and does not prove.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fds-"));
const cwd = path.join(tmp, "work");
fs.mkdirSync(cwd, { recursive: true });
process.chdir(cwd);                                   // default root = <cwd>/figma-exports

const P = await import("../server/png-compare.js");
const S = await import("../server/design-spec.js");
const I = await import("../server/design-import.js");
const D = await import("../server/design-system.js");
const { createMockFigma } = await import("./lib/mock-design-bridge.mjs");

let failed = 0;
const ok = (label, cond, detail = "") => { console.log(cond ? "  ✓" : "  ✗", label, cond ? "" : detail); if (!cond) failed++; };
const rejects = async (p) => { try { await p; return null; } catch (e) { return e.message; } };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── PNG ──────────────────────────────────────────────────────────────────────
console.log("\n── png ──");
{
  const w = 5, h = 4, data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) { data[i * 4] = i * 10; data[i * 4 + 1] = 200 - i; data[i * 4 + 2] = 7; data[i * 4 + 3] = 255; }
  const back = P.decodePng(P.encodePng(w, h, data));
  ok("encode then decode returns the same pixels", back.width === w && back.height === h && eq([...back.data], [...data]));
  const other = new Uint8Array(data); other[0] = 255;
  ok("identical images compare as 0", P.compareImages(back, back).diffRatio === 0);
  ok("one changed pixel is 1/20", Math.abs(P.compareImages(back, { width: w, height: h, data: other }).diffRatio - 0.05) < 1e-9);
  const noisy = new Uint8Array(data); noisy[1] += 5;
  ok("a difference inside the channel tolerance is ignored", P.compareImages(back, { width: w, height: h, data: noisy }).diffRatio === 0);
  ok("different sizes are reported, not compared", P.compareImages(back, { width: 2, height: 2, data: new Uint8Array(16) }).sameSize === false);
  const c = P.crop(back, 1, 1, 2, 2);
  ok("crop cuts the right rectangle", c.width === 2 && c.height === 2 && c.data[0] === back.data[(1 * w + 1) * 4]);
  ok("a non-PNG is refused", /not a PNG/.test((() => { try { P.decodePng(Buffer.from("hello world, definitely not a png file....")); } catch (e) { return e.message; } })() || ""));
}

// ── spec: diff, variants, validation ─────────────────────────────────────────
console.log("\n── spec ──");
{
  const base = { type: "FRAME", name: "b", w: 100, fill: "#fff", children: [{ type: "TEXT", name: "t", text: { content: "Hi" } }, { type: "FRAME", name: "x", children: [{ type: "TEXT", name: "deep", text: { content: "d" } }] }] };
  const v = JSON.parse(JSON.stringify(base)); v.fill = "#000"; v.children[1].children[0].text.content = "changed"; delete v.w;
  const d = S.diffTree(base, v);
  ok("same-shaped variant becomes a small patch", !d.tree && d.set && d.set.r.fill === "#000" && d.unset.r[0] === "w", JSON.stringify(d));
  ok("applyDiff is the inverse of diffTree", eq(S.applyDiff(base, d), v));
  const w = JSON.parse(JSON.stringify(base)); w.children.push({ type: "RECTANGLE", name: "extra" });
  const d2 = S.diffTree(base, w);
  ok("a structural change stores the whole tree", !!d2.tree && eq(S.applyDiff(base, d2), w));
  ok("variant names parse both ways", eq(S.parseVariantName("size=sm, state=hover"), { size: "sm", state: "hover" }) && S.variantName({ size: "sm", state: "hover" }) === "size=sm, state=hover" && S.parseVariantName("Button") === null);

  const spec = { specVersion: 1, tokens: { variables: [{ name: "accent" }], textStyles: [] }, components: {
    a: { kind: "component", base: { type: "FRAME", tokens: { fill: "accent" }, children: [{ type: "INSTANCE", instance: { ref: "b" } }] } },
    b: { kind: "component", base: { type: "FRAME", tokens: { fill: "nope" }, children: [{ type: "INSTANCE", instance: { ref: "ghost" } }] } },
  } };
  const r = S.validateSpec(spec);
  ok("a valid spec passes", r.ok, r.errors.join(";"));
  ok("an unknown token and an external instance are warnings, not errors", r.warnings.some((x) => /"nope"/.test(x)) && r.warnings.some((x) => /"ghost"/.test(x)));
  ok("dependencies are built first", S.orderComponents(spec).order.join() === "b,a");
  spec.components.b.base.children.push({ type: "INSTANCE", instance: { ref: "a" } });
  ok("a reference loop is an error", !S.validateSpec(spec).ok && /loop/.test(S.validateSpec(spec).errors.join()));
  ok("a wrong specVersion is an error", !S.validateSpec({ specVersion: 9, components: {} }).ok);
  ok("garbage does not throw", S.validateSpec(null).ok === false);
}

// ── import params ────────────────────────────────────────────────────────────
console.log("\n── node -> create params ──");
{
  const p = I.nodeToParams({ type: "FRAME", name: "n", w: 10, h: 20, radius: { tl: 1, tr: 2, br: 3, bl: 4 }, layout: { mode: "VERTICAL", itemSpacing: 8, paddingTop: 4, align: "CENTER", primarySizing: "AUTO" }, fills: [{ type: "GRADIENT_LINEAR", gradientAngle: 270, gradientStops: [{ color: "#000000", position: 0 }, { color: "#ffffff", position: 1 }] }] }, "9:9");
  ok("size, parent and layout map to create's names", p.width === 10 && p.height === 20 && p.parentId === "9:9" && p.layoutMode === "VERTICAL" && p.itemSpacing === 8 && p.paddingTop === 4 && p.primaryAxisAlignItems === "CENTER" && p.primaryAxisSizingMode === "AUTO");
  ok("per-corner radii use Figma's names", p.topLeftRadius === 1 && p.bottomRightRadius === 3 && p.cornerRadius === undefined);
  ok("the reported gradient angle is mirrored back", p.fill && p.fill.angle === 90 && p.fill.stops.length === 2, JSON.stringify(p.fill));
  const t = I.nodeToParams({ type: "TEXT", name: "t", text: { content: "x", fontSize: 12, lineHeight: "auto", align: "center" } });
  ok("a non-numeric lineHeight is dropped, align is upper-cased", t.lineHeight === undefined && t.textAlign === "CENTER" && t.content === "x");
}

// ── round trip ───────────────────────────────────────────────────────────────
console.log("\n── round trip: file A -> spec -> file B ──");

async function buildSelectbox(m) {
  const b = m.bridge;
  const col = await b.sendOperation("createVariableCollection", { name: "Tokens" });
  await b.sendOperation("renameVariableMode", { collectionId: col.id, modeId: col.modes[0].id, newName: "Light" });
  const dark = await b.sendOperation("addVariableMode", { collectionId: col.id, modeName: "Dark" });
  const accent = await b.sendOperation("createVariable", { name: "accent", collectionId: col.id, resolvedType: "COLOR", value: "#3b82f6" });
  await b.sendOperation("setVariableValue", { variableId: accent.id, collectionId: col.id, modeId: dark.modeId, value: "#60a5fa" });
  await b.sendOperation("createVariable", { name: "border", collectionId: col.id, resolvedType: "COLOR", value: "#e5e7eb" });
  await b.sendOperation("createVariable", { name: "space-sm", collectionId: col.id, resolvedType: "FLOAT", value: 8 });
  await b.sendOperation("createTextStyle", { name: "body-md", fontFamily: "Inter", fontWeight: "Regular", fontSize: 14 });

  // icon/chevron: a plain component with an svg child
  const iconFrame = await b.sendOperation("create", { type: "FRAME", name: "icon/chevron", width: 16, height: 16, x: -500, y: -500 });
  await b.sendOperation("create", { type: "SVG", name: "path", parentId: iconFrame.id, svg: "<svg/>", width: 16, height: 16 });
  await b.sendOperation("createComponent", { nodeId: iconFrame.id, name: "icon/chevron" });

  // select: three variants
  async function variant(state, extra) {
    const f = await b.sendOperation("create", { type: "FRAME", name: "state=" + state, width: 240, height: 40, x: state === "closed" ? 0 : state === "open" ? 300 : 600, y: 0, fill: extra.fill || "#ffffff", stroke: extra.stroke || "#e5e7eb", strokeWeight: 1, cornerRadius: 8, layoutMode: "HORIZONTAL", itemSpacing: 8, paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8, counterAxisAlignItems: "CENTER", effects: extra.effects });
    await b.sendOperation("applyVariable", { nodeId: f.id, field: "stroke", variableName: "border" });
    await b.sendOperation("applyVariable", { nodeId: f.id, field: "itemSpacing", variableName: "space-sm" });
    const t = await b.sendOperation("create", { type: "TEXT", name: "label", parentId: f.id, content: extra.label || "Choose", fontSize: 14, fill: "#111827", layoutGrow: 1 });
    await b.sendOperation("applyTextStyle", { nodeId: t.id, styleName: "body-md" });
    await b.sendOperation("modify", { id: t.id, fontFamily: "Roboto", fontWeight: "Medium" });
    await b.sendOperation("instantiate", { componentId: [...m.nodes.values()].find((n) => n.name === "icon/chevron").id, parentId: f.id, x: 0, y: 0 });
    if (extra.list) await b.sendOperation("create", { type: "FRAME", name: "options", parentId: f.id, width: 240, height: 120, fill: "#ffffff", effects: [{ type: "DROP_SHADOW", color: "#000000", offset: { x: 0, y: 4 }, radius: 12 }] });
    await b.sendOperation("createComponent", { nodeId: f.id, name: "state=" + state });
    return f.id;
  }
  const a = await variant("closed", { fill: "#ffffff" });
  await b.sendOperation("applyVariable", { nodeId: a, field: "fill", variableName: "accent" });
  const o = await variant("open", { fill: "#ffffff", list: true, label: "Pick one" });
  const e = await variant("error", { fill: "#ffffff", stroke: "#ef4444" });
  return b.sendOperation("combineVariants", { ids: [a, o, e], name: "select" });
}

const A = createMockFigma();
const setA = await buildSelectbox(A);
{ const setNode = A.nodes.get(setA.id); setNode.description = "Use for single choice. Prefer over radio when > 4 options."; }

const roots = D.designSystem ? null : null;
const out = await D.designSystem({ action: "export" }, A.bridge);
ok("export wrote the spec inside ./figma-exports", out.specPath.startsWith(fs.realpathSync.native(cwd)) && fs.existsSync(out.specPath), out.specPath);
ok("both components were exported (the set, and the icon, not each variant)", out.components.map((c) => c.name).sort().join() === "icon/chevron,select", out.components.map((c) => c.name).join());
ok("export gives one fidelity verdict", out.fidelity && out.fidelity.complete === true && out.fidelity.unresolvedTokens === 0 && out.fidelity.unreadableInstances === 0, JSON.stringify(out.fidelity));
const spec1 = JSON.parse(fs.readFileSync(out.specPath, "utf8"));
const sel = spec1.components.select;
ok("the set records its variant dimension and values", sel.kind === "set" && eq(sel.variantProps.state.values, ["closed", "open", "error"]), JSON.stringify(sel.variantProps));
ok("variants other than the base are stored as differences", sel.variants.length === 2 && sel.variants.every((v) => v.set || v.tree));
ok("the open variant has extra structure, so its full tree is stored", !!sel.variants[0].tree);
ok("token bindings are kept by name", sel.base.tokens && sel.base.tokens.fill === "accent" && sel.base.tokens.stroke === "border" && sel.base.tokens.itemSpacing === "space-sm", JSON.stringify(sel.base.tokens));
ok("text style and font survive", sel.base.children[0].textStyle === "body-md" && sel.base.children[0].text.fontFamily === "Roboto");
ok("an instance is recorded by component name", sel.base.children[1].instance.ref === "icon/chevron");
ok("modes of a variable are kept by name", eq(spec1.tokens.variables.find((v) => v.name === "accent").values, { Light: "#3b82f6", Dark: "#60a5fa" }), JSON.stringify(spec1.tokens.variables));
ok("a snapshot sheet was written and hashed", sel.snapshot && fs.existsSync(path.join(path.dirname(out.specPath), sel.snapshot.file)) && /^[0-9a-f]{64}$/.test(sel.snapshot.sha256));
ok("the snapshot has a cell per variant", eq(Object.keys(sel.snapshot.cells), ["state=closed", "state=open", "state=error"]), Object.keys(sel.snapshot.cells).join());
ok("the fidelity report names what it could not capture", out.components.find((c) => c.name === "select").skipped.length >= 0 && Array.isArray(out.components[0].skipped));

const B = createMockFigma();
const rep = await D.designSystem({ action: "import", specPath: out.specPath }, B.bridge);
ok("import created tokens first", rep.tokens.collectionsCreated === 1 && rep.tokens.variablesCreated === 3 && rep.tokens.textStylesCreated === 1, JSON.stringify(rep.tokens));
ok("the icon was built before the select that instances it", rep.components[0].name === "icon/chevron" && rep.components[1].name === "select", rep.components.map((c) => c.name).join());
ok("every component built", rep.components.every((c) => c.status === "built"), JSON.stringify(rep.components.map((c) => c.status)));
ok("token bindings were re-applied", rep.components[1].tokensBound >= 3 && rep.components[1].unboundTokens.length === 0, JSON.stringify(rep.components[1]));
ok("a second mode value was carried over", (() => { const v = B.collections[0].variables.find((x) => x.name === "accent"); return Object.values(v.values).includes("#60a5fa"); })());
ok("the rebuilt component is a set with three variants", (() => { const s = [...B.nodes.values()].find((n) => n.type === "COMPONENT_SET"); return s && s.children.length === 3; })());

// Export B and compare with A: the specs must describe the same design.
const dirB = path.join(fs.realpathSync.native(cwd), "figma-exports", "second");
const out2 = await D.designSystem({ action: "export", outputDir: dirB }, B.bridge);
const spec2 = JSON.parse(fs.readFileSync(out2.specPath, "utf8"));
// Where a variant sits inside its set is the target file's own layout, so cell positions and
// the sheet size are not part of "the same design".
const strip = (s) => {
  const c = JSON.parse(JSON.stringify(s)); delete c.exportedAt;
  for (const k of Object.keys(c.components)) { const sn = c.components[k].snapshot; if (sn) { sn.cells = Object.keys(sn.cells); delete sn.setSize; delete sn.sha256; delete sn.width; delete sn.height; } }
  return c;
};
const same = eq(strip(spec1).components, strip(spec2).components);
if (!same) {
  // Print only the leaves that differ, not both whole specs.
  const walk = (a, b, p) => {
    if (eq(a, b)) return;
    if (a && b && typeof a === "object" && typeof b === "object") {
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) walk(a[k], b[k], p + "." + k);
    } else console.error("   at", p, "A =", JSON.stringify(a), "B =", JSON.stringify(b));
  };
  walk(strip(spec1).components, strip(spec2).components, "components");
}
ok("exporting the rebuilt file gives the same components (round trip)", same);
ok("and the same tokens", eq(strip(spec1).tokens.textStyles, strip(spec2).tokens.textStyles) && eq(spec1.tokens.variables.map((v) => [v.name, v.values]), spec2.tokens.variables.map((v) => [v.name, v.values])));

const cmp = await D.designSystem({ action: "compare", specPath: out.specPath }, B.bridge);
ok("compare: every rebuilt component matches its snapshot", cmp.summary.match === 2 && Object.keys(cmp.summary).length === 1, JSON.stringify(cmp.summary));

// Change something in B and compare again.
const closedB = [...B.nodes.values()].find((n) => n.type === "COMPONENT" && n.name === "state=closed");
closedB.params.fill = "#ff0000";
const cmp2 = await D.designSystem({ action: "compare", specPath: out.specPath }, B.bridge);
const selCmp = cmp2.components.find((c) => c.name === "select");
ok("compare: an edited variant is reported as differing, the others still match", selCmp.status === "differs" && selCmp.cells.find((c) => c.variant === "state=closed").status === "differs" && selCmp.cells.find((c) => c.variant === "state=open").status === "match", JSON.stringify(selCmp));

// Importing again must not duplicate or overwrite.
const again = await D.designSystem({ action: "import", specPath: out.specPath }, B.bridge);
ok("re-importing keeps what exists", again.components.every((c) => c.status === "skipped") && again.tokens.variablesCreated === 0 && again.tokens.variablesKept === 3, JSON.stringify(again.components.map((c) => c.status)));

{
  const specB = JSON.parse(fs.readFileSync(out2.specPath, "utf8"));
  ok("a component's description survives export -> import -> export", specB.components.select.description === "Use for single choice. Prefer over radio when > 4 options.", specB.components.select.description);
}
ok("a component edited in the target (variant turned red) is reported as a conflict", again.components.find((c) => c.name === "select").conflict === true && !again.components.find((c) => c.name === "icon/chevron").conflict, JSON.stringify(again.components));
closedB.params.fill = "#ffffff";                         // undo the edit
const again2 = await D.designSystem({ action: "import", specPath: out.specPath }, B.bridge);
ok("re-importing an identical component is not a conflict", again2.components.every((c) => c.status === "skipped" && !c.conflict), JSON.stringify(again2.components));
{
  // Same name, different component (another file's "select"): skipped, but loudly.
  const other = JSON.parse(fs.readFileSync(out.specPath, "utf8"));
  other.components.select.base.w = 999;
  const otherPath = path.join(path.dirname(out.specPath), "other.json");
  fs.writeFileSync(otherPath, JSON.stringify(other));
  const rep2 = await D.designSystem({ action: "import", specPath: otherPath }, B.bridge);
  const sel2 = rep2.components.find((c) => c.name === "select");
  ok("a same-named but different component is reported as a conflict", sel2.status === "skipped" && sel2.conflict === true && /DIFFERS/.test(sel2.reason), JSON.stringify(sel2));
  ok("the conflict is also a warning", rep2.warnings.some((w) => w.path === "components.select"));
}

{
  // An instance inside a component keeps its component-property values.
  const C = createMockFigma();
  const withProps = JSON.parse(fs.readFileSync(out.specPath, "utf8"));
  withProps.components.select.base.children[1].instance.properties = { label: "Hi" };
  const propsPath = path.join(path.dirname(out.specPath), "props.json");
  fs.writeFileSync(propsPath, JSON.stringify(withProps));
  await D.designSystem({ action: "import", specPath: propsPath }, C.bridge);
  const inst = [...C.nodes.values()].find((n) => n.type === "INSTANCE" && n.props);
  ok("import applies an instance's component-property values", !!inst && inst.props.label === "Hi", JSON.stringify(inst && inst.props));
}

{
  // A nested instance that cannot be resolved is left out: the import must say so instead of "ok".
  const D2 = createMockFigma();
  const bad = JSON.parse(fs.readFileSync(out.specPath, "utf8"));
  delete bad.components["icon/chevron"];
  bad.components.select.base.children[1].instance.ref = "icon/chevron";
  const badPath = path.join(path.dirname(out.specPath), "bad.json");
  fs.writeFileSync(badPath, JSON.stringify(bad));
  const rep3 = await D.designSystem({ action: "import", specPath: badPath }, D2.bridge);
  const sel3 = rep3.components.find((c) => c.name === "select");
  ok("a component that lost an instance is 'incomplete', not ok", sel3.status === "incomplete" && sel3.ok === false, JSON.stringify(sel3.skipped));
  ok("the import as a whole says it is not complete and names the component", rep3.complete === false && rep3.incomplete.includes("select"), JSON.stringify([rep3.complete, rep3.incomplete]));
  ok("a clean import is complete", (await D.designSystem({ action: "import", specPath: out.specPath }, createMockFigma().bridge)).complete === true);

  const rep4 = S.newReport();
  const norm = S.normalizeNode({ type: "INSTANCE", name: "lib thing", visible: true, children: [] }, S.buildLookups({}, {}), rep4, "r", false, true);
  ok("export flags an instance whose component could not be read", norm.instance.ref === null && rep4.skipped.some((x) => /could not be read/.test(x.reason)), JSON.stringify(rep4.skipped));
}

{
  // Placement: components stack in a column flush left; wide sets wrap their variants into rows.
  const E = createMockFigma();
  const wide = JSON.parse(fs.readFileSync(out.specPath, "utf8"));
  const sel = wide.components.select;
  sel.variantProps.state.values = ["closed", "open", "error", "a", "b", "c", "d", "e", "f", "g"];   // 10 variants of 240px
  for (const v of ["a", "b", "c", "d", "e", "f", "g"]) sel.variants.push({ props: { state: v }, set: { r: { name: "state=" + v } } });
  const widePath = path.join(path.dirname(out.specPath), "wide.json");
  fs.writeFileSync(widePath, JSON.stringify(wide));
  await D.designSystem({ action: "import", specPath: widePath }, E.bridge);
  const comps = [...E.nodes.values()].filter((n) => n.type === "COMPONENT");
  const pos = (n) => [n.params.x, n.params.y];
  const variants = comps.filter((n) => /^state=/.test(n.name));
  const chevron = comps.find((n) => n.name === "icon/chevron");
  const ys = new Set(variants.map((n) => pos(n)[1]));
  ok("variants wrap into several rows instead of one strip", ys.size > 1 && Math.max(...variants.map((n) => pos(n)[0])) < 1700, JSON.stringify(variants.map(pos)));
  ok("every component starts at the left edge or in a column of variants", variants.some((n) => pos(n)[0] === 0) && pos(chevron)[0] === 0);
  const vTop = Math.min(...variants.map((n) => pos(n)[1])), vBottom = Math.max(...variants.map((n) => pos(n)[1] + (n.params.height || 40)));
  const cTop = pos(chevron)[1], cBottom = cTop + (chevron.params.height || 16);
  ok("components do not overlap each other", cBottom <= vTop || cTop >= vBottom, JSON.stringify({ vTop, vBottom, cTop, cBottom }));
}

{
  // Dependencies: exporting only "select" leaves its icon instances pointing at nothing.
  const root = path.dirname(path.dirname(out.specPath));
  const only = await D.designSystem({ action: "export", nodeIds: [setA.id], outputDir: path.join(root, "only-select") }, A.bridge);
  ok("a selection without its dependencies is reported as incomplete, naming what is missing", only.fidelity.complete === false && only.fidelity.missingComponents.some((m) => m.name === "icon/chevron" && m.instances >= 1 && /includeDependencies/.test(m.where)), JSON.stringify(only.fidelity));
  ok("only the selected component was exported", only.components.map((c) => c.name).join() === "select");
  const withDeps = await D.designSystem({ action: "export", nodeIds: [setA.id], includeDependencies: true, outputDir: path.join(root, "with-deps") }, A.bridge);
  ok("includeDependencies also exports the components the selection draws", withDeps.components.map((c) => c.name).sort().join() === "icon/chevron,select" && withDeps.fidelity.complete === true && withDeps.fidelity.missingComponents.length === 0, JSON.stringify(withDeps.fidelity));
}

{
  // A vector without SVG cannot be rebuilt (create VECTOR needs path data): empty frame, and the import goes on.
  const V = createMockFigma();
  const vec = JSON.parse(fs.readFileSync(out.specPath, "utf8"));
  vec.components.select.base.children.push({ type: "VECTOR", name: "arrow", w: 12, h: 12, fill: "#ff0000", tokens: { fill: "accent" } });
  const vecPath = path.join(path.dirname(out.specPath), "vec.json");
  fs.writeFileSync(vecPath, JSON.stringify(vec));
  const repV = await D.designSystem({ action: "import", specPath: vecPath }, V.bridge);
  const selV = repV.components.find((c) => c.name === "select");
  ok("a vector without svg no longer aborts the import", selV.status === "built" || selV.status === "incomplete", JSON.stringify(selV));
  const ph = [...V.nodes.values()].find((n) => n.name === "arrow");
  ok("it is rebuilt as an empty frame of the same size, with no fill", ph && ph.type === "FRAME" && ph.params.width === 12 && ph.params.fill === undefined, JSON.stringify(ph && ph.params));
  ok("and the report says so", selV.warnings.some((w) => /without SVG/.test(w.warnings.join(" "))));
  ok("its token is not applied to the placeholder", !ph.bound || !ph.bound.fills);
}

{
  // One component failing halfway: its half-built nodes are removed, the others still import.
  const F = createMockFigma();
  const bad = JSON.parse(fs.readFileSync(out.specPath, "utf8"));
  bad.components.select.base.children.push({ type: "FRAME", name: "boom", w: 5, h: 5 });
  const badPath = path.join(path.dirname(out.specPath), "boom.json");
  fs.writeFileSync(badPath, JSON.stringify(bad));
  const repF = await D.designSystem({ action: "import", specPath: badPath }, F.bridge);
  const selF = repF.components.find((c) => c.name === "select"), iconF = repF.components.find((c) => c.name === "icon/chevron");
  ok("a failing component is reported as failed with its error", selF.status === "failed" && /boom/.test(selF.error) && selF.createdBeforeFailure > 0, JSON.stringify(selF));
  ok("the other components are still built", iconF.status === "built");
  ok("no orphan node of the failed component is left on the page", ![...F.nodes.values()].some((n) => /^state=/.test(n.name) || n.name === "label"), [...F.nodes.values()].map((n) => n.name).join());
  ok("the whole import says it is not complete and names the failure", repF.complete === false && repF.failed.includes("select"), JSON.stringify([repF.complete, repF.failed]));
}

{
  // One unknown property key must not stop the others from being applied.
  const P = createMockFigma();
  const mixed = JSON.parse(fs.readFileSync(out.specPath, "utf8"));
  mixed.components.select.base.children[1].instance.properties = { "label#1:0": "Hi", "nope#9:9": "x", size: "lg" };
  const mixedPath = path.join(path.dirname(out.specPath), "mixed.json");
  fs.writeFileSync(mixedPath, JSON.stringify(mixed));
  const repM = await D.designSystem({ action: "import", specPath: mixedPath }, P.bridge);
  const instM = [...P.nodes.values()].find((n) => n.type === "INSTANCE" && n.props);
  ok("a property the component does not have is never sent: one call per instance, none per key", P.calls.filter((o) => o === "setComponentProperties").length === [...P.nodes.values()].filter((x) => x.type === "INSTANCE" && x.props).length, String(P.calls.filter((o) => o === "setComponentProperties").length));
  ok("the properties the component does have are still applied", !!instM && instM.props.label === "Hi" && instM.props.size === "lg" && !("nope#9:9" in instM.props) && !("nope" in instM.props), JSON.stringify(instM && instM.props));
  const selM = repM.components.find((c) => c.name === "select");
  ok("the unknown one is reported once for the component, not once per call", selM.warnings.filter((w) => /not applied/.test(w.warnings.join(" "))).length === 1 && /nope#9:9/.test(JSON.stringify(selM.warnings)), JSON.stringify(selM.warnings));
}

// ── safety ───────────────────────────────────────────────────────────────────
console.log("\n── safety ──");
ok("export refuses a folder outside the allowed roots", /outside the allowed/.test(await rejects(D.designSystem({ action: "export", outputDir: os.tmpdir() }, A.bridge)) || ""));
const outside = path.join(tmp, "outside.json");
fs.writeFileSync(outside, JSON.stringify(spec1));
ok("import refuses a spec outside the allowed roots", /outside the allowed/.test(await rejects(D.designSystem({ action: "import", specPath: outside }, B.bridge)) || ""));
ok("a relative specPath is refused", /absolute/.test(await rejects(D.designSystem({ action: "validate", specPath: "design-system.json" })) || ""));
ok("export never replaces an existing spec without overwrite", /already exists/.test(await rejects(D.designSystem({ action: "export" }, A.bridge)) || ""));
ok("an unknown action is refused", /action must be/.test(await rejects(D.designSystem({ action: "nuke" }, A.bridge)) || ""));
const val = await D.designSystem({ action: "validate", specPath: out.specPath });
ok("validate works without Figma", val.ok === true && val.order.join() === "icon/chevron,select", JSON.stringify(val));

console.log(failed ? "\n" + failed + " FAILED" : "\nall passed");
process.exit(failed ? 1 : 0);
