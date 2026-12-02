// ─── HANDLERS COMPONENTS ───
// Component listing and instantiation.
// Split out of handlers-write.js; concatenated into one scope by
// scripts/build-plugin.js, so these files share globals and do not import.

handlers.listComponents = async () => {
  await figma.loadAllPagesAsync();
  const comps = figma.root.findAllWithCriteria({ types: ["COMPONENT"] });
  return comps.map(c => ({ id: c.id, name: c.name, key: c.key || null }));
};

// Expose Figma's loadAllPagesAsync so user code can opt-in before queries that
// span pages. Required when the plugin runs under documentAccess: dynamic-page
// (see plugin/manifest.json) — figma.root.findOne / findAll only sees pages
// that have been loaded. Internal handlers call this themselves where needed
// (listComponents, instantiate); this op lets user code do the same from
// figma_write blocks.
handlers.loadAllPagesAsync = async function() {
  await figma.loadAllPagesAsync();
  return { loaded: true, pageCount: figma.root.children.length };
};

// combineVariants — merge COMPONENT nodes into one component set. Each component's
// name must already be its variant string ("size=sm, state=hover"); Figma reads the
// properties from those names. Components keep the x/y they have now, so place them
// apart first or they will overlap inside the set.
handlers.combineVariants = async function(params) {
  var ids = params.ids || [];
  if (!Array.isArray(ids) || ids.length < 1) throw new Error("combineVariants needs ids: an array of COMPONENT node ids");
  var nodes = [];
  for (var i = 0; i < ids.length; i++) {
    var n = await findNodeByIdAsync(ids[i]);
    if (!n) throw new Error("Node not found: " + ids[i]);
    if (n.type !== "COMPONENT") throw new Error("combineVariants needs COMPONENT nodes; " + ids[i] + " is " + n.type + ". Convert it with createComponent first.");
    nodes.push(n);
  }
  var parent = nodes[0].parent || figma.currentPage;
  var set = figma.combineAsVariants(nodes, parent);
  if (params.name) set.name = params.name;
  if (typeof params.description === "string") set.description = params.description;
  invalidateComponentNames();
  return {
    id: set.id, name: set.name, key: set.key || null,
    variants: set.children.map(function(c) { return { id: c.id, name: c.name }; }),
  };
};

handlers.instantiate = async function(params) {
  var componentId   = params.componentId   || null;
  var componentName = params.componentName || null;
  var parentId      = params.parentId      || null;
  var parentName    = params.parentName    || null;
  var x = params.x !== undefined ? params.x : 0;
  var y = params.y !== undefined ? params.y : 0;
  var overrides = params.overrides || null;

  // Under documentAccess: dynamic-page, figma.root.findOne only sees already-
  // loaded pages. Without this, lookup silently fails for any component that
  // lives on an unvisited page — even when called by id. listComponents does
  // the same dance for the same reason.
  await figma.loadAllPagesAsync();

  var comp = null;
  if (componentId) {
    comp = figma.root.findOne(function(n) { return n.id === componentId && n.type === "COMPONENT"; });
  } else if (componentName) {
    comp = figma.root.findOne(function(n) { return n.name === componentName && n.type === "COMPONENT"; });
  }
  if (!comp) throw new Error("Component " + (componentId || componentName) + " not found");

  var inst = comp.createInstance();
  inst.x = x;
  inst.y = y;

  var parent = parentId ? (await findNodeByIdAsync(parentId)) : (parentName ? findNodeByName(parentName) : null);
  if (parent) parent.appendChild(inst);

  var applied = await applyLayerOverrides(inst, overrides);

  var info = nodeToInfo(inst);
  // Layer ids come back with the instance so the next call can modify them
  // without reading the tree first.
  var described = describeLayers(inst);
  info.layers = described.layers;
  if (described.truncated) info.layersTruncated = true;
  if (applied.unmatched.length) {
    info.unmatchedOverrides = applied.unmatched;
    info.note = "No layer named " + applied.unmatched.map(function(n) { return "\"" + n + "\""; }).join(", ") + " in this instance; see `layers` for the names that exist.";
  }
  return info;
};
