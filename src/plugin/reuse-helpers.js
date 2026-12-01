// ─── REUSE HELPERS ───
// Shared by clone, instantiate and create so that reusing something is cheaper
// than redrawing it: edit a copy's layers in the same call, get its layer ids back
// without another read, and be told when a node being drawn already exists as a
// component. Concatenated into one scope by scripts/build-plugin.js.

// Apply { "Layer name": { text, fill, stroke, opacity, visible, fontSize, cornerRadius } }
// to descendants of `root` (the first layer with that name). Returns the names that
// matched no layer: a silent skip made models think an override had worked.
async function applyLayerOverrides(root, overrides) {
  var unmatched = [];
  if (!overrides || typeof overrides !== "object") return { unmatched: unmatched };
  var names = Object.keys(overrides);
  for (var oi = 0; oi < names.length; oi++) {
    var layerName = names[oi];
    var ov = overrides[layerName] || {};
    var target = (function(lName) {
      return root.findOne(function(n) { return n.name === lName; });
    })(layerName);
    if (!target) { unmatched.push(layerName); continue; }

    if (ov.text !== undefined && target.type === "TEXT") {
      await figma.loadFontAsync(target.fontName);
      target.characters = String(ov.text);
    }
    if (ov.fill !== undefined) {
      var fillNorm = normalizeHex(ov.fill);
      if (fillNorm) target.fills = solidFill(fillNorm);
    }
    if (ov.stroke !== undefined) {
      var strokeNorm = normalizeHex(ov.stroke);
      if (strokeNorm) target.strokes = solidStroke(strokeNorm);
    }
    if (ov.opacity !== undefined) target.opacity = ov.opacity;
    if (ov.visible !== undefined) target.visible = Boolean(ov.visible);
    if (ov.fontSize !== undefined && target.type === "TEXT") {
      await figma.loadFontAsync(target.fontName);
      target.fontSize = ov.fontSize;
    }
    if (ov.cornerRadius !== undefined && "cornerRadius" in target) {
      target.cornerRadius = ov.cornerRadius;
    }
  }
  return { unmatched: unmatched };
}

// Compact list of a copy's layers ({ id, name, type, text? }) so the next call can
// modify them by id instead of reading the whole tree first.
function describeLayers(root, limit) {
  var max = limit || 60;
  var all = root.findAll ? root.findAll(function() { return true; }) : [];
  var layers = [];
  for (var i = 0; i < all.length && layers.length < max; i++) {
    var n = all[i];
    var entry = { id: n.id, name: n.name, type: n.type };
    if (n.type === "TEXT") {
      var chars = String(n.characters == null ? "" : n.characters);
      entry.text = chars.length > 80 ? chars.slice(0, 80) + "…" : chars;
    }
    layers.push(entry);
  }
  return { layers: layers, truncated: all.length > layers.length };
}

// ── Existing components, by name ────────────────────────────────────────────
// Looked up on every create() to warn about redrawing, so it is cached briefly:
// a batch of 50 creates must not run 50 document searches. createComponent
// invalidates it, so a component made earlier in the same call is seen.
var _componentNames = { at: 0, byName: null };

function invalidateComponentNames() { _componentNames.byName = null; }

function knownComponentsByName() {
  var now = Date.now();
  if (_componentNames.byName && now - _componentNames.at < 5000) return _componentNames.byName;
  var byName = {};
  var found = [];
  try {
    found = figma.root.findAllWithCriteria({ types: ["COMPONENT", "COMPONENT_SET"] });
  } catch (e) {
    try { found = figma.currentPage.findAllWithCriteria({ types: ["COMPONENT", "COMPONENT_SET"] }); } catch (e2) { found = []; }
  }
  for (var i = 0; i < found.length; i++) {
    var c = found[i];
    // Variants live inside a set and are named "Prop=Value": the set is what a person means.
    if (c.parent && c.parent.type === "COMPONENT_SET") continue;
    var key = String(c.name).toLowerCase();
    if (!byName[key]) byName[key] = { id: c.id, name: c.name, type: c.type };
  }
  _componentNames = { at: now, byName: byName };
  return byName;
}

// Advice, not an error: drawing a frame whose name is an existing component's name
// is almost always a redraw of something shared.
function reuseWarning(name, nodeType, parent) {
  if (!name || (nodeType !== "FRAME" && nodeType !== "GROUP")) return null;
  // Building the parts of a component master is not a redraw.
  for (var p = parent; p && p.type !== "PAGE" && p.type !== "DOCUMENT"; p = p.parent) {
    if (p.type === "COMPONENT" || p.type === "COMPONENT_SET") return null;
  }
  var hit = knownComponentsByName()[String(name).toLowerCase()];
  if (!hit) return null;
  return "A " + (hit.type === "COMPONENT_SET" ? "component set" : "component") + " named \"" + hit.name + "\" (" + hit.id + ") already exists. " +
    "Reuse it with figma.instantiate({ componentId: \"" + hit.id + "\", parentId, x, y, overrides }) instead of drawing it again.";
}
