// Rebuild a design-system spec inside a Figma file by driving the plugin's
// existing operations (create, applyVariable, createComponent, combineVariants...).
// The translation from a spec node to `create` params is pure (nodeToParams) so
// it is tested without Figma; the walk that issues the calls takes a bridge.
import { buildComponentEntry, expandVariants, orderComponents, parseVariantName, variantName } from "./design-spec.js";

const ROW_WIDTH = 1600;   // a row of variants is wrapped before it gets wider than this
const SET_GAP = 80;      // space between one component and the next on the page
const GAP = 24;

/** Spec fill entries (get_design shape) -> what `create` understands. */
function toCreateFill(f) {
  if (!f || f.visible === false) return null;
  if (f.type === "SOLID") return f.opacity !== undefined ? { hex: f.color, opacity: f.opacity } : { hex: f.color };
  if (f.type === "GRADIENT_LINEAR" || f.type === "GRADIENT_RADIAL") {
    // get_design reports the angle as atan2(m10, m00) of the transform; the builder
    // writes [[cos, sin], [-sin, cos]], so the two are mirror images of each other.
    const reported = f.gradientAngle !== undefined ? f.gradientAngle : 0;
    return {
      gradient: {
        type: f.type,
        angle: f.type === "GRADIENT_LINEAR" ? (360 - reported) % 360 : undefined,
        stops: (f.gradientStops || []).map((s) => ({ color: s.color, position: s.position })),
      },
    };
  }
  return null;   // image fills etc.
}

/** A VECTOR / BOOLEAN_OPERATION with no SVG markup: there is no path to draw, so it becomes an empty frame of the same size. */
export function isPlaceholder(node) {
  return (node.type === "VECTOR" || node.type === "BOOLEAN_OPERATION") && !node.svg;
}

/** Spec node -> params for the plugin's `create` (children are created separately). */
export function nodeToParams(node, parentId) {
  const p = { type: node.type === "GROUP" || node.type === "COMPONENT" ? "FRAME" : node.type, name: node.name };
  if (parentId) p.parentId = parentId;
  if (node.x !== undefined) p.x = node.x;
  if (node.y !== undefined) p.y = node.y;
  if (node.w !== undefined) p.width = node.w;
  if (node.h !== undefined) p.height = node.h;

  if (node.fill !== undefined) p.fill = node.fill;
  if (node.fillOpacity !== undefined) p.fillOpacity = node.fillOpacity;
  if (node.fills && node.fills.length) {
    const first = toCreateFill(node.fills.find((f) => toCreateFill(f)));
    if (first && first.gradient) p.fill = first.gradient;
    else if (first && first.hex) { p.fill = first.hex; if (first.opacity !== undefined) p.fillOpacity = first.opacity; }
  }
  if (node.stroke !== undefined) p.stroke = node.stroke;
  if (node.strokeWeight !== undefined) p.strokeWeight = node.strokeWeight;
  if (node.strokeAlign !== undefined) p.strokeAlign = node.strokeAlign;
  if (node.radius !== undefined) {
    if (typeof node.radius === "number") p.cornerRadius = node.radius;
    else {
      // get_design reports per-corner radii as { tl, tr, br, bl }; create takes them by Figma's names.
      p.topLeftRadius = node.radius.tl; p.topRightRadius = node.radius.tr;
      p.bottomRightRadius = node.radius.br; p.bottomLeftRadius = node.radius.bl;
    }
  }
  if (node.opacity !== undefined) p.opacity = node.opacity;
  if (node.hidden) p.visible = false;
  if (node.clips) p.clipsContent = true;
  if (node.effects) p.effects = node.effects;
  if (node.layoutAlign) p.layoutAlign = node.layoutAlign;
  if (node.layoutGrow) p.layoutGrow = node.layoutGrow;
  if (node.svg) { p.type = "SVG"; p.svg = node.svg; }
  if (isPlaceholder(node)) {
    p.type = "FRAME";                                      // `create VECTOR` throws without path data
    for (const k of ["fill", "fillOpacity", "stroke", "strokeWeight", "strokeAlign", "cornerRadius", "topLeftRadius", "topRightRadius", "bottomRightRadius", "bottomLeftRadius", "effects", "clipsContent"]) delete p[k];
  }

  const l = node.layout;
  if (l && l.mode && l.mode !== "NONE") {
    p.layoutMode = l.mode;
    if (l.itemSpacing !== undefined) p.itemSpacing = l.itemSpacing;
    if (l.align) p.primaryAxisAlignItems = l.align;
    if (l.crossAlign) p.counterAxisAlignItems = l.crossAlign;
    if (l.paddingTop !== undefined) p.paddingTop = l.paddingTop;
    if (l.paddingRight !== undefined) p.paddingRight = l.paddingRight;
    if (l.paddingBottom !== undefined) p.paddingBottom = l.paddingBottom;
    if (l.paddingLeft !== undefined) p.paddingLeft = l.paddingLeft;
    if (l.primarySizing) p.primaryAxisSizingMode = l.primarySizing;
    if (l.counterSizing) p.counterAxisSizingMode = l.counterSizing;
    if (l.wrap) p.layoutWrap = l.wrap;
    if (l.counterAxisSpacing !== undefined) p.counterAxisSpacing = l.counterAxisSpacing;
  }

  if (node.type === "TEXT" && node.text) {
    const t = node.text;
    p.content = t.content;
    if (t.fontSize !== undefined) p.fontSize = t.fontSize;
    if (t.fontFamily) p.fontFamily = t.fontFamily;
    if (t.fontWeight) p.fontWeight = t.fontWeight;
    // create only understands a pixel number here; "auto" / "120%" strings would break it.
    if (typeof t.lineHeight === "number") p.lineHeight = t.lineHeight;
    if (t.letterSpacing !== undefined) p.letterSpacing = t.letterSpacing;
    if (t.align) p.textAlign = String(t.align).toUpperCase();
    if (t.alignVertical) p.textAlignVertical = t.alignVertical;
    if (t.autoResize) p.textAutoResize = t.autoResize;
  }
  return p;
}

/** Plan for one component: what to create, in what order. Pure, for tests. */
export function planComponent(name, entry) {
  const variants = entry.kind === "set" ? expandVariants(entry) : [{ props: {}, node: entry.base }];
  return variants.map((v, i) => ({
    index: i,
    props: v.props,
    componentName: entry.kind === "set" ? variantName(v.props) : name,
    node: v.node,
  }));
}

// ── executing against a bridge ───────────────────────────────────────────────

function tokenField(field) {
  // `fill` etc. are the names applyVariable accepts.
  return field;
}

async function resolveInstance(ctx, ref, variant) {
  const built = ctx.built[ref];
  if (built) {
    if (built.kind === "component") return built.id;
    const key = variant ? variantName(variant) : built.defaultKey;
    return built.variants[key] || built.variants[built.defaultKey];
  }
  // Already in the file: a plain component, or a set whose variant we pick by name.
  const local = ctx.local;
  const plain = (local.components || []).find((c) => c.name === ref);
  if (plain) return plain.id;
  const set = (local.componentSets || []).find((s) => s.name === ref);
  if (set) {
    const tree = await ctx.bridge.sendOperation("get_design", { id: set.id, depth: 1, detail: "minimal" }, ctx.sid);
    const kids = ((tree && tree.tree && tree.tree.children) || []).filter((k) => k.type === "COMPONENT");
    const want = variant ? variantName(variant) : null;
    const hit = (want && kids.find((k) => k.name === want)) || kids[0];
    if (hit) return hit.id;
  }
  return null;
}

// Names (without the "#id" Figma appends) of the properties the target component really has, or null when
// they cannot be read. The component ids come from what this import built, else from the file.
async function definedPropertyNames(ctx, ref) {
  ctx.propNames = ctx.propNames || new Map();
  if (ctx.propNames.has(ref)) return ctx.propNames.get(ref);
  let names = null;
  try {
    const built = ctx.built[ref];
    const local = ctx.local || {};
    const hit = built || (local.componentSets || []).concat(local.components || []).find((c) => c.name === ref);
    if (hit && hit.id) {
      const res = await ctx.bridge.sendOperation("get_design", { id: hit.id, depth: 1, detail: "full" }, ctx.sid);
      const defs = (res && res.tree ? res.tree : res || {}).componentPropertyDefinitions;
      if (defs && typeof defs === "object") names = new Set(Object.keys(defs).map((k) => k.split("#")[0]));
    }
  } catch { names = null; }
  ctx.propNames.set(ref, names);
  return names;
}

// Only send the instance properties the component has, under their plain names. The rest (TEXT / BOOLEAN /
// INSTANCE_SWAP properties, which import does not rebuild) are counted for one warning instead of N plugin errors.
async function propertiesTheComponentHas(ctx, ref, properties, report) {
  if (!properties || !Object.keys(properties).length) return null;
  const names = await definedPropertyNames(ctx, ref);
  const out = {};
  const misses = (report.propertyMisses = report.propertyMisses || {});
  for (const key of Object.keys(properties)) {
    const base = key.split("#")[0];
    if (names && !names.has(base)) {
      const m = (misses[key] = misses[key] || { count: 0, error: "not defined on the rebuilt component" });
      m.count++;
    } else out[base] = properties[key];
  }
  return out;
}

async function buildTree(ctx, node, parentId, report, path, siblingIndex) {
  if (node.instance) {
    const id = await resolveInstance(ctx, node.instance.ref, node.instance.variant);
    if (!id) {
      report.skipped.push({ path, name: node.name, reason: "instance of \"" + node.instance.ref + "\" could not be found; left out" });
      return null;
    }
    const inst = await ctx.bridge.sendOperation("instantiate", {
      componentId: id, parentId, x: node.x || 0, y: node.y || 0,
    }, ctx.sid);
    if (ctx.created) ctx.created.push(inst.id);
    const props = await propertiesTheComponentHas(ctx, node.instance.ref, node.instance.properties, report);
    if (props && Object.keys(props).length) {
      try {
        await ctx.bridge.sendOperation("setComponentProperties", { id: inst.id, properties: props }, ctx.sid);
      } catch (e) {
        // The plugin refuses the whole call when one key is unknown (typically a TEXT / BOOLEAN / INSTANCE_SWAP
        // property that this import does not rebuild). Apply them one by one so the rest still land.
        const misses = (report.propertyMisses = report.propertyMisses || {});
        for (const key of Object.keys(props)) {
          try {
            await ctx.bridge.sendOperation("setComponentProperties", { id: inst.id, properties: { [key]: props[key] } }, ctx.sid);
          } catch (e2) {
            const m = (misses[key] = misses[key] || { count: 0, error: e2.message });
            m.count++;
          }
        }
      }
    }
    if (node.layoutAlign || node.layoutGrow) {
      await ctx.bridge.sendOperation("modify", { id: inst.id, layoutAlign: node.layoutAlign, layoutGrow: node.layoutGrow }, ctx.sid);
    }
    report.built++;
    return inst.id;
  }

  const params = nodeToParams(node, parentId);
  const made = await ctx.bridge.sendOperation("create", params, ctx.sid);
  const id = made && made.id;
  if (!id) throw new Error("create returned no id for \"" + node.name + "\"");
  if (ctx.created) ctx.created.push(id);
  report.built++;
  if (isPlaceholder(node)) report.warnings.push({ path, name: node.name, warnings: ["vector shape without SVG markup rebuilt as an empty frame of the same size"] });
  if (made.warnings && made.warnings.length) report.warnings.push({ path, name: node.name, warnings: made.warnings });

  // Token bindings (literal values are already on the node, so a missing token only costs the link).
  if (node.tokens && !isPlaceholder(node)) {
    for (const field of Object.keys(node.tokens)) {
      if (!ctx.tokenNames.has(node.tokens[field])) { report.unboundTokens.push({ path, field, token: node.tokens[field] }); continue; }
      try {
        await ctx.bridge.sendOperation("applyVariable", { nodeId: id, field: tokenField(field), variableName: node.tokens[field] }, ctx.sid);
        report.bound++;
      } catch (e) {
        report.unboundTokens.push({ path, field, token: node.tokens[field], error: e.message });
      }
    }
  }
  // `create` always builds TEXT in Inter and ignores fontFamily, so set the real font afterwards.
  if (node.type === "TEXT" && node.text && node.text.fontFamily && node.text.fontFamily !== "Inter") {
    try { await ctx.bridge.sendOperation("modify", { id, fontFamily: node.text.fontFamily, fontWeight: node.text.fontWeight }, ctx.sid); }
    catch (e) { report.warnings.push({ path, name: node.name, warnings: ["font " + node.text.fontFamily + " " + (node.text.fontWeight || "") + ": " + e.message] }); }
  }
  if (node.textStyle && ctx.styleNames.has(node.textStyle)) {
    try { await ctx.bridge.sendOperation("applyTextStyle", { nodeId: id, styleName: node.textStyle }, ctx.sid); }
    catch (e) { report.warnings.push({ path, name: node.name, warnings: ["text style \"" + node.textStyle + "\": " + e.message] }); }
  }

  const kids = node.children || [];
  for (let i = 0; i < kids.length; i++) {
    await buildTree(ctx, kids[i], id, report, path + "/" + i, i);
  }
  return id;
}

export async function importTokens(spec, bridge, sid, report) {
  const tokens = spec.tokens || {};
  const existing = await bridge.sendOperation("get_variables", {}, sid);
  const have = new Map();
  for (const c of (existing && existing.collections) || []) {
    for (const v of c.variables || []) have.set(v.name, { id: v.id, collection: c.name });
  }
  const collections = new Map((existing.collections || []).map((c) => [c.name, c]));
  const names = new Set(have.keys());

  const byCollection = new Map();
  for (const v of tokens.variables || []) {
    if (!byCollection.has(v.collection)) byCollection.set(v.collection, []);
    byCollection.get(v.collection).push(v);
  }
  for (const [colName, vars] of byCollection) {
    let col = collections.get(colName);
    let modeIds = null;
    if (!col) {
      const created = await bridge.sendOperation("createVariableCollection", { name: colName }, sid);
      col = { id: created.id, modes: created.modes };
      report.tokens.collectionsCreated++;
      const specModes = vars[0].modes || [];
      modeIds = {};
      if (created.modes[0] && specModes[0]) {
        if (created.modes[0].name !== specModes[0]) {
          await bridge.sendOperation("renameVariableMode", { collectionId: created.id, modeId: created.modes[0].id, newName: specModes[0] }, sid);
        }
        modeIds[specModes[0]] = created.modes[0].id;
      }
      for (const m of specModes.slice(1)) {
        const added = await bridge.sendOperation("addVariableMode", { collectionId: created.id, modeName: m }, sid);
        modeIds[m] = added.modeId;
      }
    } else {
      modeIds = {};
      for (const m of col.modes || []) modeIds[m.name] = m.id;
    }
    for (const v of vars) {
      if (have.has(v.name)) { report.tokens.variablesKept++; continue; }
      const modes = Object.keys(v.values || {});
      const first = modes[0];
      const created = await bridge.sendOperation("createVariable", {
        name: v.name, collectionId: col.id, resolvedType: v.type, value: v.values[first],
      }, sid);
      report.tokens.variablesCreated++;
      names.add(v.name);
      for (const m of modes.slice(1)) {
        if (!modeIds[m]) continue;
        await bridge.sendOperation("setVariableValue", { variableId: created.id, collectionId: col.id, modeId: modeIds[m], value: v.values[m] }, sid);
      }
    }
  }
  for (const v of tokens.variables || []) names.add(v.name);
  return names;
}

export async function importTextStyles(spec, bridge, sid, report) {
  const have = await bridge.sendOperation("get_styles", {}, sid);
  const names = new Set(((have && have.textStyles) || []).map((s) => s.name));
  for (const s of (spec.tokens && spec.tokens.textStyles) || []) {
    if (names.has(s.name)) { report.tokens.textStylesKept++; continue; }
    try {
      await bridge.sendOperation("createTextStyle", {
        name: s.name, fontFamily: s.fontFamily, fontWeight: s.fontWeight, fontSize: s.fontSize,
        lineHeight: s.lineHeight, letterSpacing: s.letterSpacing,
      }, sid);
      report.tokens.textStylesCreated++;
    } catch (e) {
      report.warnings.push({ path: "tokens.textStyles", name: s.name, warnings: [e.message] });
    }
    names.add(s.name);
  }
  return names;
}

// Compares the spec with what the file already holds, field by field (a node's x/y never enters the spec).
async function existingDiffers(ctx, name, entry) {
  if (!ctx.lookups) return null;
  const found = (ctx.local.componentSets || []).concat(ctx.local.components || []).find((c) => c.name === name);
  if (!found) return null;
  try {
    const res = await ctx.bridge.sendOperation("get_design", { id: found.id, depth: 20, detail: "full" }, ctx.sid);
    const { entry: live } = buildComponentEntry(res && res.tree ? res.tree : res, ctx.lookups);
    if (live.kind !== entry.kind) return "kind " + live.kind + " vs " + entry.kind;
    const diff = [];
    for (const k of ["base", "variants", "variantProps"]) {
      if (JSON.stringify(live[k] === undefined ? null : live[k]) !== JSON.stringify(entry[k] === undefined ? null : entry[k])) diff.push(k);
    }
    return diff.length ? "differs in " + diff.join(", ") : null;
  } catch (e) { return { unknown: e.message }; }
}

/** Build every component in dependency order. Returns { built: {name: {...}} }. */
export async function importComponents(spec, bridge, sid, ctxExtra, report) {
  const { order } = orderComponents(spec);
  const local = await bridge.sendOperation("get_local_components", {}, sid);
  const ctx = Object.assign({ bridge, sid, local, built: {} }, ctxExtra);
  const existingNames = new Set([...(local.components || []).map((c) => c.name), ...(local.componentSets || []).map((s) => s.name)]);

  for (const name of order) {
    const entry = spec.components[name];
    if (existingNames.has(name)) {
      const item = { name, status: "skipped", reason: "a component with this name already exists in the file" };
      const drift = await existingDiffers(ctx, name, entry);
      if (drift && drift.unknown) {
        item.reason += "; it could not be compared with the spec (" + drift.unknown + ")";
      } else if (drift) {
        item.conflict = true;
        item.reason += ", and it DIFFERS from the spec (" + drift + "). Instances will use the existing one. Rename or delete it in the file, then import again.";
        report.warnings.push({ path: "components." + name, warnings: ["existing component differs from the spec: " + drift] });
      }
      report.components.push(item);
      continue;
    }
    const plan = planComponent(name, entry);
    const sub = { built: 0, bound: 0, skipped: [], warnings: [], unboundTokens: [] };
    const compIds = [];
    const maxW = Math.max(...plan.map((p) => p.node.w || 100));
    const maxH = Math.max(...plan.map((p) => p.node.h || 40));
    // Variants wrap into rows (a 45-variant Button is not one endless strip); each component
    // starts below the previous one, flush with the left edge, so nothing lands on top of anything.
    const cols = Math.max(1, Math.min(plan.length, Math.floor(ROW_WIDTH / (maxW + GAP))));
    const rows = Math.ceil(plan.length / cols);
    const top = ctx.nextY || 0;
    ctx.nextY = top + rows * (maxH + GAP) + SET_GAP;
    let ok = true;
    ctx.created = [];
    try {
    for (const step of plan) {
      const node = Object.assign({}, step.node, { name: step.componentName });
      // Variants sit side by side so they do not overlap once combined.
      node.x = (step.index % cols) * (maxW + GAP);
      node.y = top + Math.floor(step.index / cols) * (maxH + GAP);
      const frameId = await buildTree(ctx, node, null, sub, "r", 0);
      const made = await bridge.sendOperation("createComponent", { nodeId: frameId, name: step.componentName, description: entry.kind === "set" ? undefined : (entry.description || undefined) }, sid);
      ctx.created.push(made.id);
      compIds.push({ id: made.id, key: variantName(step.props), props: step.props });
    }
    let result;
    if (entry.kind === "set") {
      result = await bridge.sendOperation("combineVariants", { ids: compIds.map((c) => c.id), name, description: entry.description || undefined }, sid);
      ctx.created.push(result.id);
      const variants = {};
      for (const c of compIds) variants[c.key] = c.id;
      ctx.built[name] = { kind: "set", id: result.id, variants, defaultKey: compIds[0].key };
    } else {
      ctx.built[name] = { kind: "component", id: compIds[0].id };
    }
    } catch (e) {
      // Remove what this component had created so far (these are our own nodes, hence force),
      // report it, and carry on with the next component.
      const orphans = ctx.created.slice();
      let cleaned = 0;
      if (orphans.length) {
        try { await bridge.sendOperation("delete", { ids: orphans.reverse(), force: true }, sid); cleaned = orphans.length; } catch { /* best effort */ }
      }
      delete ctx.built[name];
      report.components.push({ name, status: "failed", kind: entry.kind, variants: plan.length, error: e.message, createdBeforeFailure: orphans.length, cleanedUp: cleaned === orphans.length && orphans.length > 0 ? true : (orphans.length === 0 ? true : false), ok: false });
      ctx.created = null;
      continue;
    }
    ctx.created = null;
    if (sub.propertyMisses) {
      const list = Object.entries(sub.propertyMisses).sort((x, y) => y[1].count - x[1].count).slice(0, 10)
        .map(([k, m]) => k + " (" + m.count + "x)");
      sub.warnings.push({ path: "components." + name, warnings: ["instance component properties not applied because the instance's component has no such property: " + list.join(", ") + ". They are TEXT / BOOLEAN / INSTANCE_SWAP properties, which import does not rebuild."] });
    }
    // Leaving things out is not "ok": a component with dropped instances is built but incomplete.
    const incomplete = sub.skipped.some((x) => /instance/i.test(x.reason || ""));
    report.components.push({
      name, status: incomplete ? "incomplete" : "built", kind: entry.kind, variants: plan.length,
      nodes: sub.built, tokensBound: sub.bound,
      unboundTokens: sub.unboundTokens, skipped: sub.skipped, warnings: sub.warnings, ok: ok && !incomplete,
    });
  }
  return ctx.built;
}

export { parseVariantName };
