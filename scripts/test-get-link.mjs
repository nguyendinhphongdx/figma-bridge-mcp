#!/usr/bin/env node
/** get_link: shareable URL for a node, and an honest "unavailable" when figma.fileKey is not exposed. */
import { readFileSync } from "node:fs";
import { loadPlugin } from "./lib/load-plugin.mjs";
import { READ_OPS } from "../server/allowed-ops.js";

let failed = 0;
const ok = (label, cond, detail = "") => { console.log(cond ? "  ✓" : "  ✗", label, cond ? "" : detail); if (!cond) failed++; };

function world({ fileKey, fileName = "My Project: v2" } = {}) {
  const nodes = {
    "12:34": { id: "12:34", name: "Home" },
    "I12:34;5:6": { id: "I12:34;5:6", name: "Button" },
    "7:8": { id: "7:8", name: "Detail" },
  };
  const page = { id: "0:1", name: "Page 1", selection: [], findOne: (fn) => Object.values(nodes).find(fn) || null };
  const figma = { currentPage: page, root: { id: "0:0", name: fileName }, getNodeByIdAsync: async (id) => nodes[id] || null };
  if (fileKey !== undefined) figma.fileKey = fileKey;
  return { sb: loadPlugin({ figma }), page, nodes };
}

console.log("\n── with a file key ──");
{
  const { sb, page, nodes } = world({ fileKey: "AbC123xyz" });
  let r = await sb.handlers.get_link({ id: "12:34" });
  ok("node link uses design/<key>/<name>?node-id=a-b", r.available === true && r.url === "https://www.figma.com/design/AbC123xyz/My%20Project%3A%20v2?node-id=12-34", r.url);
  ok("returns the file key and node info", r.fileKey === "AbC123xyz" && r.nodeId === "12:34" && r.nodeName === "Home");
  r = await sb.handlers.get_link({ id: "I12:34;5:6" });
  ok("instance child ids keep their separators, encoded", r.url.endsWith("?node-id=I12-34%3B5-6"), r.url);
  r = await sb.handlers.get_link({ name: "Detail" });
  ok("a node can be found by name", r.nodeId === "7:8" && /node-id=7-8$/.test(r.url));
  page.selection = [nodes["7:8"]];
  r = await sb.handlers.get_link({});
  ok("with no node given, the current selection is used", r.nodeId === "7:8");
  page.selection = [];
  r = await sb.handlers.get_link({});
  ok("with nothing selected it links to the file", r.available === true && r.nodeId === null && r.url === "https://www.figma.com/design/AbC123xyz/My%20Project%3A%20v2", r.url);
  let msg = ""; try { await sb.handlers.get_link({ id: "9:9" }); } catch (e) { msg = e.message; }
  ok("an unknown node is an error", /Node not found/.test(msg), msg);
}

console.log("\n── without a file key ──");
{
  const { sb } = world({});
  const r = await sb.handlers.get_link({ id: "12:34" });
  ok("reports unavailable instead of inventing a URL", r.available === false && r.url === null && r.fileKey === null);
  ok("explains why and what to do", /enablePrivatePluginApi/.test(r.hint) && /Copy link/.test(r.hint));
  ok("still returns the node it resolved", r.nodeId === "12:34" && r.fileName === "My Project: v2");
}

console.log("\n── wiring ──");
ok("operation is on the read allowlist", READ_OPS.includes("get_link"));
const defs = readFileSync(new URL("../server/tool-definitions.js", import.meta.url), "utf8");
ok("figma_read lists get_link", /"get_link"/.test(defs));
const manifest = JSON.parse(readFileSync(new URL("../plugin/manifest.json", import.meta.url), "utf8"));
ok("manifest opts into the private plugin API", manifest.enablePrivatePluginApi === true);
ok("built plugin contains the handler", /handlers\.get_link/.test(readFileSync(new URL("../plugin/code.js", import.meta.url), "utf8")));
ok("plugin UI counts it as a read", /READ_OPS = \[[^\]]*"get_link"/.test(readFileSync(new URL("../plugin/ui.html", import.meta.url), "utf8")));

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
