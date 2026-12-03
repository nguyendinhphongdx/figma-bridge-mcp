// An in-memory stand-in for the plugin, just rich enough for the design-system
// tools: it stores what `create` was asked for and reads it back in the shape
// get_design produces. It encodes MY understanding of the plugin's contract, not
// real Figma behaviour, so a pass here proves the two directions agree with each
// other, not that Figma agrees with them.
import { encodePng } from "../../server/png-compare.js";

export function createMockFigma() {
  let seq = 1;
  const nodes = new Map();           // id -> node
  const pageChildren = [];
  const collections = [];            // { id, name, modes:[{id,name}], variables:[{id,name,resolvedType,values}] }
  const textStyles = [];
  const calls = [];

  const newId = () => "1:" + seq++;
  const varById = (id) => { for (const c of collections) for (const v of c.variables) if (v.id === id) return v; return null; };
  const varByName = (n) => { for (const c of collections) for (const v of c.variables) if (v.name === n) return v; return null; };

  function treeOf(n, depth) {
    const p = n.params || {};
    const t = { id: n.id, name: n.name, type: n.type, x: p.x || 0, y: p.y || 0, width: p.width, height: p.height };
    if (p.fill !== undefined && typeof p.fill === "string") t.fill = p.fill;
    if (p.fillOpacity !== undefined) t.fillOpacity = p.fillOpacity;
    if (p.stroke !== undefined) t.stroke = p.stroke;
    if (p.strokeWeight !== undefined && p.stroke !== undefined) t.strokeWeight = p.strokeWeight;
    if (p.cornerRadius !== undefined) t.cornerRadius = p.cornerRadius;
    if (p.opacity !== undefined) t.opacity = p.opacity;
    if (p.visible === false) t.visible = false;
    if (p.clipsContent) t.clipsContent = true;
    if (p.effects) t.effects = p.effects;
    if (p.layoutAlign) t.layoutAlign = p.layoutAlign;
    if (p.layoutGrow) t.layoutGrow = p.layoutGrow;
    if (p.svg) t.svgMarkup = p.svg;
    if (p.layoutMode && p.layoutMode !== "NONE") {
      t.layout = {
        mode: p.layoutMode, itemSpacing: p.itemSpacing || 0, align: p.primaryAxisAlignItems || "MIN", crossAlign: p.counterAxisAlignItems || "MIN",
        paddingTop: p.paddingTop || 0, paddingRight: p.paddingRight || 0, paddingBottom: p.paddingBottom || 0, paddingLeft: p.paddingLeft || 0,
      };
      if (p.primaryAxisSizingMode) t.layout.primarySizing = p.primaryAxisSizingMode;
      if (p.counterAxisSizingMode) t.layout.counterSizing = p.counterAxisSizingMode;
    }
    if (n.type === "TEXT") {
      t.content = p.content; t.fontSize = p.fontSize; t.fontFamily = n.font ? n.font.family : "Inter";
      t.fontWeight = n.font ? n.font.style : (p.fontWeight || "Regular"); t.textAlign = (p.textAlign || "left").toLowerCase();
      if (typeof p.lineHeight === "number") t.lineHeight = p.lineHeight;
      if (p.fill !== undefined) t.fill = p.fill;
    }
    if (n.textStyleId) t.textStyleId = n.textStyleId;
    if (n.bound && Object.keys(n.bound).length) {
      t.boundVariables = {};
      for (const f of Object.keys(n.bound)) t.boundVariables[f === "fills" || f === "strokes" ? f : f] = f === "fills" || f === "strokes" ? [n.bound[f]] : n.bound[f];
    }
    if (n.type === "INSTANCE") {
      const main = nodes.get(n.componentId);
      t.componentName = main.name; t.componentId = main.id;
      if (main.parentId && nodes.get(main.parentId).type === "COMPONENT_SET") t.componentSetName = nodes.get(main.parentId).name;
    }
    if (n.type === "COMPONENT_SET") {
      const size = setSize(n); t.width = size.w; t.height = size.h;
      t.description = n.description || ""; t.componentPropertyDefinitions = n.defs;
    }
    if (n.type === "COMPONENT") t.description = n.description || "";
    if (n.type === "COMPONENT" && n.name === "icon/chevron") t.componentPropertyDefinitions = { "label#1:0": { type: "TEXT", defaultValue: "x" }, size: { type: "VARIANT", defaultValue: "sm" } };
    if (n.children.length && depth > 0) t.children = n.children.map((id) => treeOf(nodes.get(id), depth - 1));
    return t;
  }

  // A deterministic picture of a node: a solid block whose colour depends on how it is drawn.
  function fingerprint(n) {
    const own = JSON.stringify(treeOf(n, 99), (k, v) => (k === "id" || k === "componentId" || k === "x" || k === "y" ? undefined : v));
    let h = 7;
    for (let i = 0; i < own.length; i++) h = (h * 31 + own.charCodeAt(i)) >>> 0;
    return [h & 255, (h >> 8) & 255, (h >> 16) & 255];
  }
  function paint(width, height, rgb) {
    const data = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) { data[i * 4] = rgb[0]; data[i * 4 + 1] = rgb[1]; data[i * 4 + 2] = rgb[2]; data[i * 4 + 3] = 255; }
    return data;
  }
  function imageOf(n, scale) {
    const w = Math.round((n.params.width || 100) * scale), h = Math.round((n.params.height || 100) * scale);
    if (n.type !== "COMPONENT_SET") return { w, h, data: paint(w, h, fingerprint(n)) };
    // A set is drawn as the sheet: each variant's block at its own position.
    const sw = Math.round(setSize(n).w * scale), sh = Math.round(setSize(n).h * scale);
    const data = new Uint8Array(sw * sh * 4);
    for (const id of n.children) {
      const c = nodes.get(id), rgb = fingerprint(c);
      const x0 = Math.round((c.params.x || 0) * scale), y0 = Math.round((c.params.y || 0) * scale);
      const cw = Math.round((c.params.width || 100) * scale), ch = Math.round((c.params.height || 100) * scale);
      for (let y = y0; y < Math.min(sh, y0 + ch); y++) for (let x = x0; x < Math.min(sw, x0 + cw); x++) {
        const o = (y * sw + x) * 4; data[o] = rgb[0]; data[o + 1] = rgb[1]; data[o + 2] = rgb[2]; data[o + 3] = 255;
      }
    }
    return { w: sw, h: sh, data };
  }
  function setSize(n) {
    let w = 0, h = 0;
    for (const id of n.children) { const c = nodes.get(id); w = Math.max(w, (c.params.x || 0) + (c.params.width || 100)); h = Math.max(h, (c.params.y || 0) + (c.params.height || 100)); }
    return { w, h };
  }

  const ops = {
    async get_variables() {
      return { collections: collections.map((c) => ({ id: c.id, name: c.name, modes: c.modes, variables: c.variables.map((v) => ({ id: v.id, name: v.name, resolvedType: v.resolvedType, values: Object.assign({}, v.values), description: "" })) })) };
    },
    async createVariableCollection({ name }) {
      const c = { id: "C:" + seq++, name, modes: [{ id: "M:" + seq++, name: "Mode 1" }], variables: [] };
      collections.push(c); return { id: c.id, name, modes: c.modes };
    },
    async renameVariableMode({ collectionId, modeId, newName }) { collections.find((c) => c.id === collectionId).modes.find((m) => m.id === modeId).name = newName; return {}; },
    async addVariableMode({ collectionId, modeName }) { const c = collections.find((x) => x.id === collectionId); const m = { id: "M:" + seq++, name: modeName }; c.modes.push(m); return { modeId: m.id, modeName }; },
    async createVariable({ name, collectionId, resolvedType, value }) {
      const c = collections.find((x) => x.id === collectionId);
      const v = { id: "V:" + seq++, name, resolvedType, values: { [c.modes[0].id]: value } };
      c.variables.push(v); return { id: v.id, name };
    },
    async setVariableValue({ variableId, modeId, value }) { varById(variableId).values[modeId] = value; return {}; },
    async get_styles() { return { paintStyles: [], textStyles: textStyles.map((s) => Object.assign({ type: "TEXT" }, s)), effectStyles: [], gridStyles: [] }; },
    async createTextStyle(p) { const s = { id: "S:" + seq++, name: p.name, fontFamily: p.fontFamily, fontWeight: p.fontWeight, fontSize: p.fontSize, lineHeight: p.lineHeight === undefined ? null : p.lineHeight, letterSpacing: p.letterSpacing === undefined ? null : p.letterSpacing }; textStyles.push(s); return { id: s.id }; },
    async applyTextStyle({ nodeId, styleName }) { const s = textStyles.find((x) => x.name === styleName); if (!s) throw new Error("Text style not found: " + styleName); nodes.get(nodeId).textStyleId = s.id; return {}; },
    async applyVariable({ nodeId, field, variableName }) {
      const v = varByName(variableName); if (!v) throw new Error("Variable not found: " + variableName);
      const key = { fill: "fills", stroke: "strokes", cornerRadius: "topLeftRadius" }[field] || field;
      (nodes.get(nodeId).bound = nodes.get(nodeId).bound || {})[key] = v.id; return {};
    },
    async get_local_components() {
      const comps = [...nodes.values()].filter((n) => n.type === "COMPONENT").map((n) => ({ id: n.id, name: n.name }));
      const sets = [...nodes.values()].filter((n) => n.type === "COMPONENT_SET").map((n) => ({ id: n.id, name: n.name, variantCount: n.children.length }));
      return { components: comps, componentSets: sets, total: comps.length + sets.length };
    },
    async get_design({ id, depth }) { const n = nodes.get(id); if (!n) throw new Error("Node not found: " + id); return { tree: treeOf(n, depth === undefined ? 10 : depth) }; },
    async delete({ ids }) {
      const results = [];
      const drop = (id) => { const n = nodes.get(id); if (!n) return; for (const c of n.children.slice()) drop(c); nodes.delete(id); const i = pageChildren.indexOf(id); if (i >= 0) pageChildren.splice(i, 1); if (n.parentId && nodes.get(n.parentId)) { const k = nodes.get(n.parentId).children; const j = k.indexOf(id); if (j >= 0) k.splice(j, 1); } };
      for (const id of ids || []) { results.push({ deleted: true, ref: id }); drop(id); }
      return { results };
    },
    async create(p) {
      if (p.type === "VECTOR" && !p.d && !p.paths) throw new Error('[dispatch:create] VECTOR type requires "d" (path data string) or "paths" (array of {d, windingRule})');
      if (p.name === "boom") throw new Error("[dispatch:create] boom");
      const id = newId();
      const n = { id, type: p.type === "SVG" ? "VECTOR" : p.type, name: p.name || p.type, params: Object.assign({}, p), children: [], parentId: p.parentId || null };
      if (p.type === "TEXT") n.font = { family: "Inter", style: p.fontWeight || "Regular" };
      nodes.set(id, n);
      if (p.parentId) nodes.get(p.parentId).children.push(id); else pageChildren.push(id);
      return { id, name: n.name, type: n.type };
    },
    async modify({ id, fontFamily, fontWeight, layoutAlign, layoutGrow }) {
      const n = nodes.get(id);
      if (fontFamily) n.font = { family: fontFamily, style: fontWeight || (n.font && n.font.style) || "Regular" };
      if (layoutAlign) n.params.layoutAlign = layoutAlign; if (layoutGrow) n.params.layoutGrow = layoutGrow;
      return { id };
    },
    async createComponent({ nodeId, name, description }) {
      const n = nodes.get(nodeId); if (n.type !== "FRAME") throw new Error("Can only convert FRAME or GROUP to component, got: " + n.type);
      n.type = "COMPONENT"; if (name) n.name = name; if (typeof description === "string") n.description = description; return { id: n.id, name: n.name };
    },
    async combineVariants({ ids, name, description }) {
      const id = newId();
      const defs = {};
      const set = { id, type: "COMPONENT_SET", name: name || "Component set", params: {}, children: [], parentId: null, defs, description: description || "" };
      nodes.set(id, set); pageChildren.push(id);
      for (const cid of ids) {
        const c = nodes.get(cid); if (c.type !== "COMPONENT") throw new Error("combineVariants needs COMPONENT nodes");
        const i = pageChildren.indexOf(cid); if (i >= 0) pageChildren.splice(i, 1);
        c.parentId = id; set.children.push(cid);
        for (const part of c.name.split(",")) { const [k, v] = part.split("=").map((s) => s.trim()); if (!defs[k]) defs[k] = { type: "VARIANT", defaultValue: v, variantOptions: [] }; if (!defs[k].variantOptions.includes(v)) defs[k].variantOptions.push(v); }
      }
      return { id, name: set.name, variants: set.children.map((c) => ({ id: c, name: nodes.get(c).name })) };
    },
    async setComponentProperties({ id, properties }) { const n = nodes.get(id); if (!n || n.type !== "INSTANCE") throw new Error("setComponentProperties requires an INSTANCE node"); for (const k of Object.keys(properties)) if (/^nope/.test(k)) throw new Error("[dispatch:setComponentProperties] Unknown component property: " + k + ", has label#1:0. Available on main component: type, size, state"); n.props = Object.assign(n.props || {}, properties); return {}; },
    async instantiate({ componentId, parentId, x, y }) {
      const main = nodes.get(componentId); if (!main) throw new Error("Component " + componentId + " not found");
      const id = newId();
      const n = { id, type: "INSTANCE", name: main.name, params: { x, y, width: main.params.width, height: main.params.height }, children: [], parentId: parentId || null, componentId };
      nodes.set(id, n); if (parentId) nodes.get(parentId).children.push(id); else pageChildren.push(id);
      return { id, name: n.name, type: "INSTANCE" };
    },
    async export_image({ id, scale }) {
      const n = nodes.get(id); if (!n) throw new Error("Node not found: " + id);
      const img = imageOf(n, scale || 2);
      return { base64: encodePng(img.w, img.h, img.data).toString("base64"), width: img.w, height: img.h, nodeName: n.name };
    },
  };

  const bridge = {
    async sendOperation(op, params) {
      calls.push(op);
      if (!ops[op]) throw new Error("mock: operation not implemented: " + op);
      return ops[op](params || {});
    },
  };
  return { bridge, nodes, collections, calls, pageChildren, ops };
}
