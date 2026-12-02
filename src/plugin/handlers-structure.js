// ─── HANDLERS STRUCTURE ───
// reparent (move existing nodes under another parent) and fitSection.
// Concatenated into one scope by scripts/build-plugin.js, so these files share
// globals and do not import.

// Absolute canvas position of a node, or null when it has none (a PAGE).
function absolutePosition(node) {
  var t = node && node.absoluteTransform;
  return t ? { x: t[0][2], y: t[1][2] } : null;
}

function isInsideNode(candidate, ancestor) {
  for (var p = candidate; p; p = p.parent) { if (p === ancestor) return true; }
  return false;
}

// reparent — move existing nodes under another parent (page, frame, group or
// section). The nodes keep their ids and component links, unlike copy + delete.
//   ids | id        node(s) to move
//   parentId|parentName   destination
//   keepPosition    default true: stay where they are on the canvas (x/y are
//                   recomputed against the new parent). false: keep x/y as is.
//   index           optional position among the new parent's children
handlers.reparent = async function(params) {
  var p = params || {};
  var ids = Array.isArray(p.ids) ? p.ids : (p.id ? [p.id] : (p.childId ? [p.childId] : []));
  if (!ids.length) throw new Error("reparent: pass `ids` (array) or `id`.");
  var parent = p.parentId ? await findNodeByIdAsync(p.parentId) : (p.parentName ? findNodeByName(p.parentName) : null);
  if (!parent) throw new Error("reparent: parent not found (" + (p.parentId || p.parentName || "none given") + ").");
  if (typeof parent.appendChild !== "function") throw new Error("reparent: a " + parent.type + " cannot hold children.");

  var keep = p.keepPosition !== false;
  var inAutoLayout = parent.layoutMode !== undefined && parent.layoutMode !== "NONE";
  var moved = [], errors = [];

  for (var i = 0; i < ids.length; i++) {
    var node = await findNodeByIdAsync(ids[i]);
    if (!node || node.removed) { errors.push({ id: ids[i], error: "Node not found" }); continue; }
    if (isInsideNode(parent, node)) { errors.push({ id: node.id, error: "Cannot move a node into itself or its own descendant" }); continue; }
    if (node.type === "SECTION" && parent.type !== "PAGE") { errors.push({ id: node.id, error: "A SECTION can only sit on a page" }); continue; }

    var before = keep ? absolutePosition(node) : null;
    try {
      if (p.index !== undefined && typeof parent.insertChild === "function") {
        parent.insertChild(Math.max(0, Math.min(p.index + i, parent.children.length)), node);
      } else {
        parent.appendChild(node);
      }
    } catch (e) {
      errors.push({ id: node.id, error: e && e.message ? e.message : String(e) });
      continue;
    }
    // Moving between parents shifts x/y (they are relative): put the node back
    // where it was on the canvas. Inside auto-layout the parent owns the position.
    if (before && !inAutoLayout) {
      var origin = absolutePosition(parent) || { x: 0, y: 0 };
      node.x = before.x - origin.x;
      node.y = before.y - origin.y;
    }
    moved.push(nodeToInfo(node));
  }
  var result = { parentId: parent.id, parentName: parent.name, moved: moved, errors: errors };
  if (inAutoLayout && keep) result.note = "The new parent uses auto-layout, which positions its children itself; keepPosition does not apply.";
  return result;
};

// fitSection — resize a SECTION to hug its children plus padding. Children keep
// their place on the canvas; the section's origin moves instead.
handlers.fitSection = async function(params) {
  var p = params || {};
  var sec = await resolveNode(p);
  if (!sec) throw new Error("fitSection: section not found (" + (p.id || p.nodeId || p.name || "none given") + ").");
  if (sec.type !== "SECTION") throw new Error("fitSection: " + sec.type + " is not a SECTION.");
  var kids = sec.children || [];
  if (!kids.length) throw new Error("fitSection: the section has no children to fit.");
  var pad = p.padding !== undefined ? p.padding : 40;

  var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (var i = 0; i < kids.length; i++) {
    var k = kids[i];
    minX = Math.min(minX, k.x); minY = Math.min(minY, k.y);
    maxX = Math.max(maxX, k.x + k.width); maxY = Math.max(maxY, k.y + k.height);
  }
  var dx = minX - pad, dy = minY - pad;
  sec.x += dx;                 // children are relative to the section, so they move with it...
  sec.y += dy;
  for (var j = 0; j < kids.length; j++) { kids[j].x -= dx; kids[j].y -= dy; }   // ...so put them back
  sec.resizeWithoutConstraints(maxX - minX + 2 * pad, maxY - minY + 2 * pad);

  var info = nodeToInfo(sec);
  info.padding = pad;
  info.children = kids.length;
  return info;
};
