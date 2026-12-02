// ─── HANDLERS PAGES ───
// Delete / rename / reorder pages and read / set a page's background colour.
// listPages, setPage and createPage live in handlers-core.js. Concatenated into one
// scope by scripts/build-plugin.js, so these files share globals and do not import.

function findPageByParams(params) {
  var p = params || {};
  var id = p.id || p.pageId || p.nodeId;
  var name = p.name || p.pageName || p.nodeName;
  var pages = figma.root.children;
  var page = null;
  if (id) page = pages.find(function(x) { return x.id === id; }) || null;
  if (!page && name) page = pages.find(function(x) { return x.name === name; }) || null;
  if (!page) {
    throw new Error("Page not found: \"" + (name || id || "none given") + "\". Available: " +
      pages.map(function(x) { return x.name; }).join(", "));
  }
  return page;
}

// Under documentAccess: dynamic-page a page's children are only readable once it is loaded.
async function ensurePageLoaded(page) {
  if (page && typeof page.loadAsync === "function") { try { await page.loadAsync(); } catch (e) { /* already loaded */ } }
}

// deletePage — an empty page goes without ceremony; a page with content (or with
// component masters, which would break instances elsewhere) needs force:true.
handlers.deletePage = async function(params) {
  var page = findPageByParams(params);
  if (figma.root.children.length <= 1) throw new Error("Cannot delete the only page in the file.");
  await ensurePageLoaded(page);
  var count = page.children ? page.children.length : 0;
  var impact = describeDeleteImpact(page);
  if ((count > 0 || impact.hasComponents) && !(params && params.force === true)) {
    return {
      deleted: false, id: page.id, name: page.name,
      blocked: impact.hasComponents ? "contains-components" : "has-content",
      childCount: count, componentCount: impact.componentCount, componentNames: impact.componentNames,
      hint: "This page holds " + count + " top-level node(s)" +
            (impact.hasComponents ? " including " + impact.componentCount + " component master(s) whose instances would break" : "") +
            ". Pass force:true to delete it anyway."
    };
  }
  var info = { id: page.id, name: page.name };
  var switchedTo = null;
  if (page === figma.currentPage) {
    // A page cannot be removed while it is the one being viewed.
    var other = figma.root.children.find(function(x) { return x !== page; });
    await figma.setCurrentPageAsync(other);
    switchedTo = other.name;
  }
  page.remove();
  var result = Object.assign({ deleted: true }, info);
  if (switchedTo) result.switchedTo = switchedTo;
  return result;
};

handlers.renamePage = async function(params) {
  var page = findPageByParams(params);
  var newName = params && (params.newName !== undefined ? params.newName : params.to);
  if (typeof newName !== "string" || !newName.trim()) throw new Error("renamePage: pass a non-empty `newName`.");
  var previous = page.name;
  page.name = newName;
  return { id: page.id, name: page.name, previousName: previous };
};

// movePage — place a page at a 0-based position in the page list.
handlers.movePage = async function(params) {
  var page = findPageByParams(params);
  var index = params && params.index;
  if (typeof index !== "number" || isNaN(index)) throw new Error("movePage: pass a numeric `index` (0 = first).");
  var clamped = Math.max(0, Math.min(Math.floor(index), figma.root.children.length - 1));
  figma.root.insertChild(clamped, page);
  return {
    id: page.id, name: page.name, index: figma.root.children.indexOf(page),
    order: figma.root.children.map(function(x) { return x.name; }),
  };
};

handlers.getPageBackground = async function(params) {
  var p = params || {};
  var page = (p.id || p.pageId || p.name || p.pageName || p.nodeId || p.nodeName) ? findPageByParams(p) : figma.currentPage;
  await ensurePageLoaded(page);
  var bgs = page.backgrounds || [];
  var solid = bgs.find(function(b) { return b.type === "SOLID"; });
  var out = {
    id: page.id, name: page.name,
    hex: solid ? rgbToHex(solid.color) : null,
    opacity: solid && solid.opacity !== undefined ? solid.opacity : 1,
    backgrounds: bgs.map(function(b) {
      return b.type === "SOLID" ? { type: "SOLID", hex: rgbToHex(b.color), opacity: b.opacity !== undefined ? b.opacity : 1 } : { type: b.type };
    }),
  };
  return out;
};

handlers.setPageBackground = async function(params) {
  var p = params || {};
  var color = p.color !== undefined ? p.color : p.fill;
  if (!color || !normalizeHex(color)) throw new Error("setPageBackground: pass `color` as a hex value such as \"#FFFFFF\".");
  var page = (p.id || p.pageId || p.name || p.pageName || p.nodeId || p.nodeName) ? findPageByParams(p) : figma.currentPage;
  await ensurePageLoaded(page);
  page.backgrounds = solidFill(color);
  return { id: page.id, name: page.name, hex: rgbToHex(page.backgrounds[0].color) };
};
