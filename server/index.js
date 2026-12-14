#!/usr/bin/env node
// figma-bridge-mcp — MCP server entry point
// Bidirectional Figma bridge: write UI from Claude, read design back to code.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import http from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { BridgeServer, CONFIG } from "./bridge-server.js";
import { executeCode } from "./code-executor.js";
import { TOOLS } from "./tool-definitions.js";
import { getDocs } from "./api-docs.js";
import { exportFiles } from "./export-files.js";
import { designSystem } from "./design-system.js";
import { sendReadWithRetry } from "./read-retry.js";

// ── Bridge connection strategy ─────────────────────────────────────────────
// Try to start own bridge server. If port is already taken (another instance
// or standalone bridge running), connect to the existing one via HTTP client.

let bridge;
let useHttpProxy = false;

// HTTP proxy: forwards operations to existing bridge via /exec endpoint
const httpProxy = {
  port: CONFIG.PORT,
  isPluginConnected() { return true; }, // delegate health check to actual call
  get queueLength()  { return 0; },
  get lastPollAt()   { return Date.now(); },
  async sendOperation(operation, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify({ operation, params });
      // The pinned file must survive the hop: dropping it here sent every call to
      // whichever tab polled last, even when the caller named a file.
      const query = sessionId ? "?sessionId=" + encodeURIComponent(sessionId) : "";
      const req = http.request({
        hostname: "127.0.0.1", port: CONFIG.PORT,
        path: "/exec" + query, method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
      }, res => {
        let data = "";
        res.on("data", chunk => data += chunk);
        res.on("end", () => {
          try {
            const parsed = JSON.parse(data);
            if (parsed.success) resolve(parsed.data);
            else reject(new Error(parsed.error || "Bridge error"));
          } catch { reject(new Error("Invalid bridge response")); }
        });
      });
      req.on("error", e => reject(new Error(`Bridge connection failed: ${e.message}`)));
      req.setTimeout(CONFIG.OP_TIMEOUT_MS, () => { req.destroy(); reject(new Error("Bridge timeout")); });
      req.end(payload);
    });
  },
  // Health check via HTTP
  async checkHealth() {
    return new Promise((resolve) => {
      const req = http.request({
        hostname: "127.0.0.1", port: CONFIG.PORT,
        path: "/health", method: "GET",
      }, res => {
        let data = "";
        res.on("data", chunk => data += chunk);
        res.on("end", () => {
          try { resolve(JSON.parse(data)); } catch { resolve({ pluginConnected: false }); }
        });
      });
      req.on("error", () => resolve({ pluginConnected: false }));
      req.setTimeout(2000, () => { req.destroy(); resolve({ pluginConnected: false }); });
      req.end();
    });
  },
};

// Check for an existing healthy bridge BEFORE starting our own.
// If one already exists and has the plugin connected, use HTTP proxy immediately.
// This prevents fallback sessions from starting unnecessary local bridges that
// #killStaleBridges() in later sessions might misclassify and kill.
const existingHealth = await httpProxy.checkHealth();
if (existingHealth.pluginConnected) {
  useHttpProxy = true;
  bridge = httpProxy;
  process.stderr.write("[figma-bridge-mcp] Existing bridge detected with plugin connected, using HTTP proxy\n");
} else {
  // No healthy primary bridge — try to start our own
  try {
    bridge = await new BridgeServer().start();
    if (bridge.listening) process.stderr.write("[figma-bridge-mcp] Bridge started on port " + bridge.port + "\n");
    else process.stderr.write("[figma-bridge-mcp] Bridge NOT started: " + bridge.bindError + "\n");
  } catch (e) {
    useHttpProxy = true;
    bridge = httpProxy;
    process.stderr.write("[figma-bridge-mcp] Bridge failed, connecting to existing bridge on port " + CONFIG.PORT + "\n");
  }

  // BridgeServer.start() never throws on EADDRINUSE (retries next port).
  // If it ended up on a fallback port but primary port has a live bridge, switch to proxy.
  if (!useHttpProxy && bridge.port !== CONFIG.PORT) {
    const primaryHealth = await httpProxy.checkHealth();
    if (primaryHealth.pluginConnected !== undefined) {
      // A figma-bridge-mcp bridge already owns the primary port — we are a redundant session.
      // Stop our local bridge and use HTTP proxy to avoid being killed as "stale".
      bridge.stop();
      useHttpProxy = true;
      bridge = httpProxy;
      process.stderr.write("[figma-bridge-mcp] Primary bridge exists on port " + CONFIG.PORT + ", switching to HTTP proxy\n");
    }
  }
}

// Version comes from package.json so it cannot drift from the published release.
const VERSION = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")
).version;

const server = new Server(
  { name: "figma-bridge-mcp", version: VERSION },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async ({ params: { name, arguments: args } }) => {

  // ── figma_status ──────────────────────────────────────────────────────────
  if (name === "figma_status") {
    let connected, pluginInfo = null, healthData = {};

    if (useHttpProxy) {
      healthData = await httpProxy.checkHealth();
      connected = healthData.pluginConnected;
    } else {
      connected = bridge.isPluginConnected();
    }

    // In proxy mode the sessions live in the process that owns the port, not here.
    const sessions = useHttpProxy ? (healthData.sessions || []) : bridge.getSessions();
    const open = sessions.filter((x) => x.connected);
    const picked = args?.sessionId;
    if (connected && (picked || open.length <= 1)) {
      try { pluginInfo = await bridge.sendOperation("status", {}, picked); } catch { /* brief disconnect */ }
    }

    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          bridgePort:      bridge.port || CONFIG.PORT,
          bridgeListening: useHttpProxy ? true : bridge.listening,
          bridgeError:     useHttpProxy ? null : (bridge.bindError || null),
          pluginConnected: connected,
          pluginInfo,
          mode:            useHttpProxy ? "http-proxy" : "direct",
          queueLength:     healthData.queueLength || bridge.queueLength,
          lastPollAgoMs:   healthData.lastPollAgoMs || (bridge.lastPollAt ? Date.now() - bridge.lastPollAt : null),
          stats:           healthData.stats || (bridge.stats ? bridge.stats : null),
          sessions,
          hint: (open.length > 1 && !picked)
            ? "SEVERAL FILES ARE CONNECTED. Pass sessionId (see sessions[].id and fileName) to every figma_write / figma_read / figma_rules / figma_export_files / figma_design_system call."
            : (!useHttpProxy && bridge.listening === false)
            ? "The bridge could not bind a port, so the Figma plugin can never connect. " + bridge.bindError + ". Free the port, or set FIGMA_MCP_PORT to a free one."
            : connected
            ? "CONNECTED. BEFORE drawing anything: call figma_docs to load mandatory design rules (token system, component-first, icon sizing, layer order). Skipping figma_docs causes incorrect, hardcoded, low-quality UI."
            : "Plugin not connected. In Figma Desktop: Plugins → Development → Bridge MCP for Figma → Run",
        }, null, 2),
      }],
    };
  }

  // ── figma_write ───────────────────────────────────────────────────────────
  if (name === "figma_write") {
    if (useHttpProxy) {
      const health = await httpProxy.checkHealth();
      if (!health.pluginConnected) return notConnected();
    } else if (!bridge.isPluginConnected()) return notConnected();

    const code = args?.code;
    const writeSessionId = args?.sessionId;
    if (!code || typeof code !== "string") return err("'code' is required.");

    const { success, result, error, logs } = await executeCode(code, bridge, writeSessionId);
    const parts = [];
    if (logs.length) parts.push(`Logs:\n${logs.join("\n")}`);
    parts.push(success ? `Result: ${JSON.stringify(result, null, 2)}` : `Error: ${error}`);

    return { isError: !success, content: [{ type: "text", text: parts.join("\n\n") }] };
  }

  // ── figma_read ────────────────────────────────────────────────────────────
  if (name === "figma_read") {
    if (useHttpProxy) {
      const health = await httpProxy.checkHealth();
      if (!health.pluginConnected) return notConnected();
    } else if (!bridge.isPluginConnected()) return notConnected();

    const { operation, nodeId, nodeName, scale, depth, format, detail, includeHidden, sessionId: readSessionId, ...searchParams } = args || {};
    if (!operation) return err("'operation' is required.");

    const params = {};
    if (nodeId)   params.id    = nodeId;
    if (nodeName) params.name  = nodeName;
    if (scale)    params.scale = scale;
    if (depth !== undefined) params.depth = depth;
    if (format) params.format = format;
    if (detail) params.detail = detail;
    if (includeHidden !== undefined) params.includeHidden = includeHidden;
    if (operation === "search_nodes") Object.assign(params, searchParams);

    try {
      const { data, note: retryNote } = await sendReadWithRetry(bridge, operation, params, readSessionId);

      // Return screenshot as MCP image content (displays inline in Claude Code)
      if (operation === "screenshot" && data && data.dataUrl) {
        var b64 = data.dataUrl;
        if (b64.indexOf(",") !== -1) b64 = b64.split(",")[1];
        var meta = Object.assign({}, data);
        delete meta.dataUrl;
        if (retryNote) meta.note = retryNote;
        var content = [{ type: "image", data: b64, mimeType: "image/png" }];
        if (Object.keys(meta).length > 0) {
          content.push({ type: "text", text: JSON.stringify(meta, null, 2) });
        }
        return { content: content };
      }

      if (retryNote && data && typeof data === "object" && !Array.isArray(data)) data.note = retryNote;
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    } catch (e) {
      return err(e.message);
    }
  }

  // ── figma_docs ────────────────────────────────────────────────────────────
  if (name === "figma_docs") {
    return { content: [{ type: "text", text: getDocs(args?.section) }] };
  }

  // ── figma_rules ───────────────────────────────────────────────────────────
  // Aggregate design system rules from styles + variables + components into a
  // prompt-injectable markdown block. Equivalent to official MCP's create_design_system_rules.
  if (name === "figma_rules") {
    if (useHttpProxy) {
      const health = await httpProxy.checkHealth();
      if (!health.pluginConnected) return notConnected();
    } else if (!bridge.isPluginConnected()) return notConnected();

    const sessionId = args?.sessionId;
    try {
      const [stylesData, varsData, compsData] = await Promise.all([
        bridge.sendOperation("get_styles", {}, sessionId),
        bridge.sendOperation("get_variables", {}, sessionId),
        bridge.sendOperation("get_local_components", {}, sessionId),
      ]);

      const lines = ["# Design System Rules", ""];
      lines.push("Use these tokens, styles, and components when writing code for this Figma file.", "");

      // Colors
      if (stylesData.paintStyles && stylesData.paintStyles.length) {
        lines.push("## Color Tokens (Paint Styles)");
        lines.push("```");
        stylesData.paintStyles.forEach(s => {
          if (s.hex) lines.push(`--${s.name.replace(/\//g, "-")}: ${s.hex};  /* ${s.name} */`);
        });
        lines.push("```", "");
      }

      // Variables by collection
      if (varsData.collections && varsData.collections.length) {
        varsData.collections.forEach(col => {
          if (!col.variables || !col.variables.length) return;
          lines.push(`## Variables — ${col.name}`);
          const modes = col.modes.map(m => m.name);
          if (modes.length > 1) lines.push(`Modes: ${modes.join(" | ")}`);
          lines.push("```");
          col.variables.forEach(v => {
            const vals = Object.values(v.valuesByMode || {});
            const preview = vals.length > 0 ? String(vals[0]) : "";
            lines.push(`${v.name} (${v.resolvedType})${preview ? ": " + preview : ""}`);
          });
          lines.push("```", "");
        });
      }

      // Typography
      if (stylesData.textStyles && stylesData.textStyles.length) {
        lines.push("## Typography Styles");
        lines.push("```");
        stylesData.textStyles.forEach(s => {
          lines.push(`${s.name}: ${s.fontFamily} ${s.fontWeight} ${s.fontSize}px${s.lineHeight ? " / " + s.lineHeight + "px" : ""}`);
        });
        lines.push("```", "");
      }

      // Components
      if (compsData.componentSets && compsData.componentSets.length) {
        lines.push("## Component Sets (use with get_component_map)");
        compsData.componentSets.forEach(s => {
          const desc = s.description ? ` — ${s.description}` : "";
          lines.push(`- **${s.name}** (${s.variantCount} variants)${desc}`);
        });
        lines.push("");
      }
      if (compsData.components && compsData.components.length) {
        lines.push("## Standalone Components");
        compsData.components.slice(0, 40).forEach(c => {
          const desc = c.description ? ` — ${c.description}` : "";
          lines.push(`- **${c.name}** (${c.width}×${c.height})${desc}`);
        });
        if (compsData.components.length > 40) lines.push(`  …and ${compsData.components.length - 40} more`);
        lines.push("");
      }

      lines.push("---");
      lines.push("_Generated by figma-bridge-mcp figma_rules. Re-run when design system changes._");

      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (e) {
      return err("figma_rules failed: " + e.message);
    }
  }

  // ── figma_export_files ────────────────────────────────────────────────────
  // Writes to disk, so it is a separate tool: users can allow or deny it on its own.
  if (name === "figma_export_files") {
    if (useHttpProxy) {
      const health = await httpProxy.checkHealth();
      if (!health.pluginConnected) return notConnected();
    } else if (!bridge.isPluginConnected()) return notConnected();

    try {
      const result = await exportFiles(args || {}, bridge);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (e) {
      return err("figma_export_files failed: " + e.message);
    }
  }

  // ── figma_design_system ───────────────────────────────────────────────────
  // Reads and writes files on disk and rebuilds components, so it is its own tool too.
  if (name === "figma_design_system") {
    const action = args && args.action;
    if (action !== "validate") {
      if (useHttpProxy) {
        const health = await httpProxy.checkHealth();
        if (!health.pluginConnected) return notConnected();
      } else if (!bridge.isPluginConnected()) return notConnected();
    }
    try {
      const result = await designSystem(args || {}, bridge);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (e) {
      return err("figma_design_system failed: " + e.message);
    }
  }

  return err(`Unknown tool: ${name}`);
});

function notConnected() {
  return {
    isError: true,
    content: [{
      type: "text",
      text: "Figma plugin not connected. Run the 'Bridge MCP for Figma' plugin in Figma Desktop first.",
    }],
  };
}

function err(msg) {
  return { isError: true, content: [{ type: "text", text: msg }] };
}

await server.connect(new StdioServerTransport());
