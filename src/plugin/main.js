// ─── PLUGIN ENTRY POINT ───────────────────────────────────────────────────────

figma.showUI(__html__, { width: 320, height: 420, title: "Bridge MCP for Figma" });

// ─── DISPATCHER ───────────────────────────────────────────────────────────────

// Sanitize data before postMessage — remove Symbol values (e.g. figma.mixed)
// that cannot be serialized via structured clone / JSON
function sanitizeForPostMessage(obj) {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === "symbol") return "mixed";
  if (typeof obj === "number" || typeof obj === "string" || typeof obj === "boolean") return obj;
  if (Array.isArray(obj)) return obj.map(sanitizeForPostMessage);
  if (typeof obj === "object") {
    var clean = {};
    for (var key in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        var val = obj[key];
        if (typeof val === "symbol") {
          clean[key] = "mixed";
        } else {
          clean[key] = sanitizeForPostMessage(val);
        }
      }
    }
    return clean;
  }
  return obj;
}

// Each plugin run is its own bridge session, named after the open file plus a
// random suffix. Without an id every file polled as "_default", so a second open
// file shared (and fought over) the first one's queue. The suffix keeps two files
// with the same name apart; figma_status lists the ids to pin.
var bridgeSessionId = (function() {
  var slug = String(figma.root.name || "file").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "file";
  return slug + "-" + Math.random().toString(36).slice(2, 6);
})();

function postSessionInfo() {
  figma.ui.postMessage({ type: "session-info", sessionId: bridgeSessionId, fileName: figma.root.name, version: "{{PLUGIN_VERSION}}" });
}
postSessionInfo();

figma.ui.onmessage = async (request) => {
  // UI settings (port, log level, ...) persist per user via clientStorage: the
  // plugin iframe has no reliable localStorage. These carry no op id.
  if (request && request.type === "settings-get") {
    var savedSettings = null;
    try { savedSettings = await figma.clientStorage.getAsync("bridgeSettings"); } catch (e) { /* storage unavailable */ }
    figma.ui.postMessage({ type: "settings", settings: savedSettings || null });
    postSessionInfo(); // the UI asks for settings once loaded, so this one is never lost
    return;
  }
  if (request && request.type === "settings-set") {
    try { await figma.clientStorage.setAsync("bridgeSettings", request.settings); } catch (e) { /* ignore */ }
    return;
  }

  const { id, operation, params } = request;
  const handler = handlers[operation];

  if (!handler) {
    figma.ui.postMessage({
      id, operation, success: false,
      error: `Unknown operation "${operation}". Available: ${Object.keys(handlers).join(", ")}`,
    });
    return;
  }

  try {
    var data = await handler(params || {});
    figma.ui.postMessage({ id: id, operation: operation, success: true, data: sanitizeForPostMessage(data) });
  } catch (err) {
    var errMsg = "[dispatch:" + operation + "] " + (err && err.message ? err.message : String(err));
    figma.ui.postMessage({ id: id, operation: operation, success: false, error: errMsg });
  }
};
