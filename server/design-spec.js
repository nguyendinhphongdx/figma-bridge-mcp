// Design-system spec: a plain-JSON description of tokens + components that any
// Figma file can be turned into and rebuilt from. Everything here is pure data
// manipulation (no bridge, no disk), so it is covered by scripts/test-design-spec.mjs
// without a live Figma.
//
// Shape (specVersion 1):
//   tokens.variables  [{ collection, name, type, modes:[...], values:{ mode: value } }]
//   tokens.textStyles [{ name, fontFamily, fontWeight, fontSize, lineHeight, letterSpacing }]
//   components        { "<name>": { kind, description, properties, variantProps, base, variants } }
// A node is { type, name, w, h, ... } with literal values AND a `tokens` map
// (field -> variable name) so a rebuilt node is correct even if the token is
// missing, and rebinds when it exists.

export const SPEC_VERSION = 1;

const SUPPORTED = new Set(["FRAME", "TEXT", "RECTANGLE", "ELLIPSE", "INSTANCE", "GROUP", "LINE", "VECTOR", "BOOLEAN_OPERATION", "COMPONENT"]);

// ── token lookup ─────────────────────────────────────────────────────────────

/** Variable and style lookups keyed by Figma id, built from get_variables / get_styles. */
export function buildLookups(varsData, stylesData) {
  const vars = {};
  for (const c of (varsData && varsData.collections) || []) {
    for (const v of c.variables || []) vars[v.id] = { name: v.name, collection: c.name, type: v.resolvedType };
  }
  const textStyles = {};
  for (const s of (stylesData && stylesData.textStyles) || []) textStyles[s.id] = s.name;
  const paintStyles = {};
  for (const s of (stylesData && stylesData.paintStyles) || []) paintStyles[s.id] = s.name;
  return { vars, textStyles, paintStyles };
}

/** Token section of the spec from get_variables + get_styles. */
export function buildTokens(varsData, stylesData) {
  const variables = [];
  for (const c of (varsData && varsData.collections) || []) {
    const modeNames = {};
    for (const m of c.modes || []) modeNames[m.id] = m.name;
    for (const v of c.variables || []) {
      const values = {};
      for (const k of Object.keys(v.values || {})) values[modeNames[k] || k] = v.values[k];
      variables.push({ collection: c.name, name: v.name, type: v.resolvedType, modes: (c.modes || []).map((m) => m.name), values });
    }
  }
  const textStyles = ((stylesData && stylesData.textStyles) || []).map((s) => ({
    name: s.name, fontFamily: s.fontFamily, fontWeight: s.fontWeight, fontSize: s.fontSize,
    lineHeight: s.lineHeight, letterSpacing: s.letterSpacing,
  }));
  return { variables, textStyles };
}

// ── node normalisation ───────────────────────────────────────────────────────

// get_design reports a binding under the Figma field name; these are the ones we keep.
const BOUND_FIELDS = {
  fills: "fill", strokes: "stroke", itemSpacing: "itemSpacing", counterAxisSpacing: "counterAxisSpacing",
  paddingLeft: "paddingLeft", paddingRight: "paddingRight", paddingTop: "paddingTop", paddingBottom: "paddingBottom",
  topLeftRadius: "cornerRadius", opacity: "opacity", width: "width", height: "height",
};

/**
 * One get_design node -> spec node. `report` collects what could not be captured.
 * `parentHasLayout` decides whether x/y matter (children of auto-layout have none).
 */
export function normalizeNode(node, lookups, report, path, parentHasLayout, isRoot) {
  if (!node) return null;
  if (!SUPPORTED.has(node.type)) {
    report.skipped.push({ path, name: node.name, type: node.type, reason: "node type not supported" });
    return null;
  }
  const out = { type: node.type === "COMPONENT" ? "FRAME" : node.type, name: node.name };
  report.captured++;

  if (isRoot || !parentHasLayout || node.layoutPositioning === "ABSOLUTE") {
    if (!isRoot && node.x !== undefined) out.x = node.x;
    if (!isRoot && node.y !== undefined) out.y = node.y;
  }
  if (node.width !== undefined) out.w = node.width;
  if (node.height !== undefined) out.h = node.height;

  if (node.fill !== undefined) out.fill = node.fill;
  if (node.fillOpacity !== undefined) out.fillOpacity = node.fillOpacity;
  if (node.fills) {
    out.fills = node.fills;
    if (node.fills.some((f) => f.type === "IMAGE")) report.skipped.push({ path, name: node.name, type: "IMAGE fill", reason: "image fills are not stored; the node is rebuilt without the image" });
  }
  if (node.stroke !== undefined) out.stroke = node.stroke;
  if (node.strokeWeight !== undefined) out.strokeWeight = node.strokeWeight;
  if (node.strokeAlign !== undefined) out.strokeAlign = node.strokeAlign;
  if (node.strokes) out.strokes = node.strokes;
  if (node.cornerRadius !== undefined) out.radius = node.cornerRadius;
  if (node.rotation !== undefined) out.rotation = node.rotation;
  if (node.opacity !== undefined) out.opacity = node.opacity;
  if (node.visible === false) out.hidden = true;
  if (node.clipsContent) out.clips = true;
  if (node.effects) out.effects = node.effects;
  if (node.layout) out.layout = node.layout;
  if (node.layoutAlign) out.layoutAlign = node.layoutAlign;
  if (node.layoutGrow) out.layoutGrow = node.layoutGrow;
  if (node.layoutPositioning) out.layoutPositioning = node.layoutPositioning;
  if (node.constraints) out.constraints = node.constraints;
  if (node.svgMarkup) out.svg = node.svgMarkup;
  else if (node.type === "VECTOR" || node.type === "BOOLEAN_OPERATION") {
    report.skipped.push({ path, name: node.name, type: node.type, reason: "vector shape without SVG markup (rebuilt as an empty placeholder)" });
  }

  if (node.type === "TEXT") {
    out.text = {
      content: node.content, fontSize: node.fontSize, fontFamily: node.fontFamily, fontWeight: node.fontWeight,
      lineHeight: node.lineHeight, letterSpacing: node.letterSpacing, align: node.textAlign,
      alignVertical: node.textAlignVertical, decoration: node.textDecoration, truncation: node.textTruncation, autoResize: node.textAutoResize,
    };
    for (const k of Object.keys(out.text)) if (out.text[k] === undefined) delete out.text[k];
    if (node.segments || node.mixedStyles) report.skipped.push({ path, name: node.name, type: "TEXT", reason: "mixed text styles inside one text node are flattened to the first style" });
    const ts = node.textStyleId && lookups.textStyles[node.textStyleId];
    if (ts) out.textStyle = ts;
  }

  if (node.type === "INSTANCE") {
    out.instance = { ref: node.componentSetName || node.componentName || null };
    if (!out.instance.ref) {
      report.skipped.push({ path, name: node.name, type: "INSTANCE", reason: "instance whose component could not be read (usually a component from an external library): import will leave it out. Export from the library file, or detach the instance first." });
    }
    if (node.componentSetName) out.instance.variant = parseVariantName(node.componentName) || undefined;
    if (node.componentPropertyValues) {
      const vals = {};
      for (const k of Object.keys(node.componentPropertyValues)) vals[k] = node.componentPropertyValues[k].value;
      out.instance.properties = vals;
    }
    if (node.overrideCount) report.skipped.push({ path, name: node.name, type: "INSTANCE", reason: node.overrideCount + " instance override(s) are not captured (only component properties are)" });
  }

  // Token bindings: keep only the ones whose variable we can name.
  if (node.boundVariables) {
    const tokens = {};
    for (const bk of Object.keys(node.boundVariables)) {
      const field = BOUND_FIELDS[bk];
      if (!field) continue;
      const raw = node.boundVariables[bk];
      const id = Array.isArray(raw) ? raw[0] : raw;
      const v = id && lookups.vars[id];
      if (v) tokens[field] = v.name;
      else if (id) report.unresolvedTokens.push({ path, field, variableId: id });
    }
    if (Object.keys(tokens).length) out.tokens = tokens;
  }

  if (node.children && node.children.length) {
    const hasLayout = !!(node.layout && node.layout.mode && node.layout.mode !== "NONE");
    const kids = [];
    node.children.forEach((c, i) => {
      const n = normalizeNode(c, lookups, report, path + "/" + i, hasLayout, false);
      if (n) kids.push(n);
    });
    if (kids.length) out.children = kids;
  }
  return out;
}

export function newReport() {
  return { captured: 0, skipped: [], unresolvedTokens: [] };
}

// ── variants as differences from a base ──────────────────────────────────────

const clone = (o) => JSON.parse(JSON.stringify(o));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function flatten(node, path, into) {
  const { children, ...own } = node;
  into[path] = own;
  (children || []).forEach((c, i) => flatten(c, path + "/" + i, into));
  return into;
}

function sameShape(a, b) {
  if (a.type !== b.type) return false;
  const ac = a.children || [], bc = b.children || [];
  if (ac.length !== bc.length) return false;
  return ac.every((c, i) => sameShape(c, bc[i]));
}

/**
 * Describe `variant` as a patch over `base`. When the two trees have the same
 * shape (the usual case: padding, colour, text, visibility change) the patch is
 * `{ set: { "0/1": { fill: "#fff" } }, unset: { "0/1": ["stroke"] } }`. When the
 * structure differs, the whole tree is stored instead.
 */
export function diffTree(base, variant) {
  if (!sameShape(base, variant)) return { tree: clone(variant) };
  const a = flatten(base, "r", {}), b = flatten(variant, "r", {});
  const set = {}, unset = {};
  for (const p of Object.keys(b)) {
    for (const k of Object.keys(b[p])) {
      if (!same(a[p][k], b[p][k])) (set[p] = set[p] || {})[k] = clone(b[p][k]);
    }
    for (const k of Object.keys(a[p])) {
      if (!(k in b[p])) (unset[p] = unset[p] || []).push(k);
    }
  }
  const out = {};
  if (Object.keys(set).length) out.set = set;
  if (Object.keys(unset).length) out.unset = unset;
  return out;
}

/** Inverse of diffTree: base + patch -> full variant tree. */
export function applyDiff(base, diff) {
  if (diff.tree) return clone(diff.tree);
  const tree = clone(base);
  const walk = (node, path) => {
    const s = diff.set && diff.set[path];
    if (s) Object.assign(node, clone(s));
    const u = diff.unset && diff.unset[path];
    if (u) for (const k of u) delete node[k];
    (node.children || []).forEach((c, i) => walk(c, path + "/" + i));
  };
  walk(tree, "r");
  return tree;
}

// ── variant names ────────────────────────────────────────────────────────────

/** "size=sm, state=hover" -> { size: "sm", state: "hover" }. Not a variant name -> null. */
export function parseVariantName(name) {
  if (!name || name.indexOf("=") === -1) return null;
  const props = {};
  for (const part of String(name).split(",")) {
    const i = part.indexOf("=");
    if (i === -1) return null;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (!k) return null;
    props[k] = v;
  }
  return props;
}

export function variantName(props) {
  return Object.keys(props).map((k) => k + "=" + props[k]).join(", ");
}

// ── building one component entry ─────────────────────────────────────────────

/**
 * get_design tree of a COMPONENT or COMPONENT_SET -> spec component entry.
 * Returns { name, entry, report, cells }. `cells` holds each variant's position
 * inside the set; the snapshot sheet is cut up with them.
 */
export function buildComponentEntry(tree, lookups) {
  const report = newReport();
  const isSet = tree.type === "COMPONENT_SET";
  const variantNodes = isSet ? (tree.children || []).filter((c) => c.type === "COMPONENT") : [tree];
  if (!variantNodes.length) throw new Error("\"" + tree.name + "\" has no variants to export.");

  const entry = {
    kind: isSet ? "set" : "component",
    description: tree.description || "",
  };

  if (isSet) {
    // Variant dimensions from the names; non-variant properties are recorded as-is.
    const dims = {};
    const props = {};
    const defs = tree.componentPropertyDefinitions || {};
    for (const k of Object.keys(defs)) {
      if (defs[k].type === "VARIANT") dims[k.replace(/#\d+:\d+$/, "")] = { default: defs[k].defaultValue, values: [] };
      else props[k.replace(/#\d+:\d+$/, "")] = { type: defs[k].type, default: defs[k].defaultValue };
    }
    for (const v of variantNodes) {
      const p = parseVariantName(v.name);
      if (!p) continue;
      for (const k of Object.keys(p)) {
        dims[k] = dims[k] || { default: p[k], values: [] };
        if (!dims[k].values.includes(p[k])) dims[k].values.push(p[k]);
      }
    }
    entry.variantProps = dims;
    if (Object.keys(props).length) entry.properties = props;
  } else if (tree.componentPropertyDefinitions) {
    const props = {};
    for (const k of Object.keys(tree.componentPropertyDefinitions)) {
      props[k.replace(/#\d+:\d+$/, "")] = { type: tree.componentPropertyDefinitions[k].type, default: tree.componentPropertyDefinitions[k].defaultValue };
    }
    if (Object.keys(props).length) entry.properties = props;
  }
  if (entry.properties) {
    report.skipped.push({ path: "r", name: tree.name, type: "component properties", reason: "text/boolean/instance-swap properties are recorded but not re-created or re-bound on import" });
  }

  const trees = variantNodes.map((v, i) => ({
    props: parseVariantName(v.name) || {},
    node: normalizeNode(v, lookups, i === 0 ? report : newReport(), "r", false, true),
    // Inside a set a variant sits at its own x/y; a lone component IS the whole image, wherever it is on the canvas.
    cell: { x: isSet ? v.x : 0, y: isSet ? v.y : 0, w: v.width, h: v.height },
  }));
  entry.base = trees[0].node;
  entry.basePropsKey = isSet ? variantName(trees[0].props) : undefined;
  if (!isSet) delete entry.basePropsKey;
  if (isSet) {
    entry.variants = trees.slice(1).map((t) => Object.assign({ props: t.props }, diffTree(trees[0].node, t.node)));
  }
  const cells = {};
  trees.forEach((t) => { cells[isSet ? variantName(t.props) : "default"] = t.cell; });
  return { name: tree.name, entry, report, cells };
}

/** Full variant trees (base first) for a set entry, for import. */
export function expandVariants(entry) {
  const out = [{ props: parsePropsKey(entry), node: entry.base }];
  for (const v of entry.variants || []) out.push({ props: v.props, node: applyDiff(entry.base, v) });
  return out;
}

function parsePropsKey(entry) {
  return entry.basePropsKey ? parseVariantName(entry.basePropsKey) || {} : {};
}

// ── validation ───────────────────────────────────────────────────────────────

function walkNodes(node, fn, path = "r") {
  fn(node, path);
  (node.children || []).forEach((c, i) => walkNodes(c, fn, path + "/" + i));
}

/** Problems that would make import fail or misbehave. Never throws. */
export function validateSpec(spec) {
  const errors = [], warnings = [];
  if (!spec || typeof spec !== "object") return { ok: false, errors: ["spec is not an object"], warnings };
  if (spec.specVersion !== SPEC_VERSION) errors.push("specVersion must be " + SPEC_VERSION + " (got " + spec.specVersion + ")");
  const comps = spec.components || {};
  const tokenNames = new Set(((spec.tokens && spec.tokens.variables) || []).map((v) => v.name));
  const styleNames = new Set(((spec.tokens && spec.tokens.textStyles) || []).map((s) => s.name));

  for (const name of Object.keys(comps)) {
    const c = comps[name];
    if (!c.base || typeof c.base !== "object") { errors.push("component \"" + name + "\" has no base"); continue; }
    const check = (node, path) => {
      if (!node.type) errors.push(name + " " + path + ": node has no type");
      if (node.instance && node.instance.ref && !comps[node.instance.ref]) {
        warnings.push(name + " " + path + ": instance of \"" + node.instance.ref + "\", which is not in this spec (it must already exist in the target file)");
      }
      if (node.tokens) for (const f of Object.keys(node.tokens)) {
        if (!tokenNames.has(node.tokens[f])) warnings.push(name + " " + path + ": token \"" + node.tokens[f] + "\" (" + f + ") is not defined in tokens.variables");
      }
      if (node.textStyle && !styleNames.has(node.textStyle)) warnings.push(name + " " + path + ": text style \"" + node.textStyle + "\" is not defined in tokens.textStyles");
    };
    walkNodes(c.base, check);
    for (const v of c.variants || []) {
      if (!v.props || !Object.keys(v.props).length) errors.push("component \"" + name + "\": a variant has no props");
      else if (c.variantProps) for (const k of Object.keys(v.props)) if (!c.variantProps[k]) errors.push("component \"" + name + "\": variant uses unknown property \"" + k + "\"");
      if (v.tree) walkNodes(v.tree, check);
    }
  }
  const order = orderComponents(spec);
  if (order.cycle) errors.push("components reference each other in a loop: " + order.cycle.join(" -> "));
  return { ok: errors.length === 0, errors, warnings };
}

/** Components in build order: anything instanced by another is built first. */
export function orderComponents(spec) {
  const comps = spec.components || {};
  const deps = {};
  for (const name of Object.keys(comps)) {
    const set = new Set();
    const add = (node) => walkNodes(node, (n) => { if (n.instance && n.instance.ref && n.instance.ref !== name && comps[n.instance.ref]) set.add(n.instance.ref); });
    if (comps[name].base) add(comps[name].base);
    for (const v of comps[name].variants || []) if (v.tree) add(v.tree);
    deps[name] = [...set];
  }
  const done = new Set(), stack = [], order = [];
  let cycle = null;
  const visit = (n) => {
    if (cycle || done.has(n)) return;
    if (stack.includes(n)) { cycle = stack.slice(stack.indexOf(n)).concat(n); return; }
    stack.push(n);
    for (const d of deps[n]) visit(d);
    stack.pop();
    done.add(n); order.push(n);
  };
  Object.keys(comps).forEach(visit);
  return { order, cycle };
}
