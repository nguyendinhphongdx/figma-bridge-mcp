// figma_design_system: export a Figma file's tokens + components to a spec on
// disk (with one snapshot sheet per component), rebuild a spec in another file,
// and compare a rebuilt component against its snapshot. Disk access follows the
// same rule as figma_export_files: only inside ./figma-exports and
// FIGMA_EXPORT_ROOTS, symlink-resolved, never replacing a file without `overwrite`.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { allowedRoots, globToRegExp, isInside, resolveOutputDir, slugify, writeFileSafe } from "./export-files.js";
import { lintTree } from "./design-lint.js";
import { buildComponentEntry, buildLookups, buildTokens, newReport, normalizeNode, orderComponents, SPEC_VERSION, validateSpec, variantName, parseVariantName } from "./design-spec.js";
import { importComponents, importTextStyles, importTokens } from "./design-import.js";
import { compareImages, crop, decodePng } from "./png-compare.js";

export const SPEC_FILE = "design-system.json";
const MAX_COMPONENTS = 50;
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function prepareDir(outputDir, roots) {
  const dir0 = resolveOutputDir(outputDir == null || outputDir === "" ? path.join(roots[0], "design-system") : outputDir, roots);
  fs.mkdirSync(dir0, { recursive: true });
  const dir = fs.realpathSync.native(dir0);              // re-check after creation: a junction may have appeared
  if (!roots.some((r) => isInside(r, dir))) throw new Error("outputDir resolves outside the allowed export folders.");
  return dir;
}

function readSpecFile(specPath, roots) {
  if (!specPath) throw new Error("specPath is required (the design-system.json written by export).");
  const raw = String(specPath);
  if (raw.includes("\0")) throw new Error("specPath contains an invalid character.");
  if (!path.isAbsolute(raw)) throw new Error("specPath must be an absolute path.");
  let real;
  try { real = fs.realpathSync.native(raw); } catch { throw new Error("specPath does not exist: " + raw); }
  if (!roots.some((r) => isInside(r, real))) {
    throw new Error("specPath is outside the allowed export folders: " + roots.join(", ") + ". Add a folder with FIGMA_EXPORT_ROOTS.");
  }
  let spec;
  try { spec = JSON.parse(fs.readFileSync(real, "utf8")); } catch (e) { throw new Error("specPath is not valid JSON: " + e.message); }
  return { spec, dir: path.dirname(real), file: real };
}

// ── export ───────────────────────────────────────────────────────────────────

// Every component and component set in the file, as export targets.
async function allLocalTargets(bridge, sid) {
  const local = await bridge.sendOperation("get_local_components", {}, sid);
  const sets = (local.componentSets || []).map((x) => ({ id: x.id, name: x.name, kind: "set" }));
  const plain = (local.components || []).filter((c) => !parseVariantName(c.name)).map((c) => ({ id: c.id, name: c.name, kind: "component" }));
  return sets.concat(plain);
}

// How many times each component is referenced by instances inside one spec entry.
function refsOf(entry) {
  const counts = new Map();
  const walk = (n) => {
    if (!n) return;
    if (n.instance && n.instance.ref) counts.set(n.instance.ref, (counts.get(n.instance.ref) || 0) + 1);
    (n.children || []).forEach(walk);
  };
  walk(entry.base);
  for (const v of entry.variants || []) walk(v.tree);
  return counts;
}

async function pickTargets(a, bridge, sid) {
  const local = await bridge.sendOperation("get_local_components", {}, sid);
  const sets = (local.componentSets || []).map((s) => ({ id: s.id, name: s.name, kind: "set" }));
  // A COMPONENT whose name reads "prop=value" is a variant child of a set, not a component of its own.
  const plain = (local.components || []).filter((c) => !parseVariantName(c.name)).map((c) => ({ id: c.id, name: c.name, kind: "component" }));
  let all = sets.concat(plain);
  if (Array.isArray(a.nodeIds) && a.nodeIds.length) {
    const want = new Set(a.nodeIds.map(String));
    all = all.filter((t) => want.has(t.id));
    const missing = [...want].filter((id) => !all.some((t) => t.id === id));
    if (missing.length) throw new Error("Not a component or component set in this file: " + missing.join(", ") + ". Pass the id of the set, not of one variant.");
  } else if (typeof a.namePattern === "string" && a.namePattern.trim()) {
    const re = globToRegExp(a.namePattern.trim());
    all = all.filter((t) => re.test(t.name));
    if (!all.length) throw new Error('No component or component set matches "' + a.namePattern + '".');
  }
  if (!all.length) throw new Error("This file has no components to export.");
  if (all.length > MAX_COMPONENTS) throw new Error("At most " + MAX_COMPONENTS + " components per export (found " + all.length + "). Narrow it with namePattern or nodeIds.");
  return all;
}

export async function exportDesignSystem(a, bridge) {
  const scale = a.scale === undefined ? 2 : Number(a.scale);
  if (!(scale >= 0.5 && scale <= 4)) throw new Error("scale must be between 0.5 and 4.");
  const roots = allowedRoots();
  const dir = prepareDir(a.outputDir, roots);
  const snapDir = path.join(dir, "snapshots");
  fs.mkdirSync(snapDir, { recursive: true });
  const overwrite = a.overwrite === true;
  const sid = a.sessionId;

  const vars = await bridge.sendOperation("get_variables", {}, sid);
  const styles = await bridge.sendOperation("get_styles", {}, sid);
  const lookups = buildLookups(vars, styles);
  const targets = await pickTargets(a, bridge, sid);

  const spec = {
    specVersion: SPEC_VERSION,
    name: a.name || "design-system",
    generator: "bridge-mcp-for-figma",
    exportedAt: new Date().toISOString(),
    tokens: buildTokens(vars, styles),
    components: {},
  };
  const summary = [], errors = [];
  const usedFiles = new Set();

  const wantDeps = a.includeDependencies === true;
  const pool = wantDeps ? await allLocalTargets(bridge, sid) : null;
  for (let ti = 0; ti < targets.length; ti++) {
    const t = targets[ti];
    try {
      const res = await bridge.sendOperation("get_design", { id: t.id, depth: 20, detail: "full" }, sid);
      const tree = res && res.tree ? res.tree : res;
      const { name, entry, report, cells } = buildComponentEntry(tree, lookups);

      let snapshot = null;
      try {
        const img = await bridge.sendOperation("export_image", { id: t.id, format: "PNG", scale }, sid);
        if (!img || !img.base64) throw new Error("plugin returned no image data");
        const buf = Buffer.from(img.base64, "base64");
        let file = slugify(name) + ".png", n = 2;
        while (usedFiles.has(file)) file = slugify(name) + "-" + n++ + ".png";
        usedFiles.add(file);
        writeFileSafe(snapDir, file, buf, overwrite);
        snapshot = { file: "snapshots/" + file, sha256: sha256(buf), scale, width: img.width, height: img.height, setSize: { w: tree.width, h: tree.height }, cells };
      } catch (e) {
        errors.push({ component: name, step: "snapshot", error: e.message });
      }
      if (snapshot) entry.snapshot = snapshot;
      spec.components[name] = entry;
      if (wantDeps) {
        // Pull in the components this one draws instances of, so the spec is self-contained.
        for (const ref of refsOf(entry).keys()) {
          if (targets.some((x) => x.name === ref)) continue;
          const dep = pool.find((x) => x.name === ref);
          if (!dep) continue;
          if (targets.length >= MAX_COMPONENTS) { errors.push({ component: ref, step: "dependency", error: "not exported: the limit of " + MAX_COMPONENTS + " components was reached" }); continue; }
          targets.push(dep);
        }
      }
      summary.push({
        name, kind: entry.kind, variants: entry.kind === "set" ? (entry.variants || []).length + 1 : 1,
        nodes: report.captured, skipped: report.skipped,
        unresolvedTokens: { count: report.unresolvedTokens.length, sample: report.unresolvedTokens.slice(0, 5) },
        snapshot: snapshot ? snapshot.file : null,
      });
    } catch (e) {
      errors.push({ component: t.name, step: "export", error: e.message });
    }
  }

  const check = validateSpec(spec);
  const specPath = writeFileSafe(dir, SPEC_FILE, JSON.stringify(spec, null, 2) + "\n", overwrite);
  // Instances that point at a component this spec does not contain: import has to leave them out.
  const uses = new Map();
  for (const entry of Object.values(spec.components)) for (const [ref, n] of refsOf(entry)) if (!spec.components[ref]) uses.set(ref, (uses.get(ref) || 0) + n);
  let localNames = null;
  if (uses.size) { try { localNames = new Set((await allLocalTargets(bridge, sid)).map((x) => x.name)); } catch { /* unknown */ } }
  const missingComponents = [...uses.entries()].sort((x, y) => y[1] - x[1]).map(([name, count]) => ({
    name, instances: count,
    where: localNames ? (localNames.has(name) ? "in this file, not exported (use includeDependencies)" : "not a component of this file (external library?)") : "unknown",
  }));
  // One verdict for the whole export, so "no errors" is not mistaken for "nothing lost".
  const unresolvedTokens = summary.reduce((n, c) => n + c.unresolvedTokens.count, 0);
  const unreadableInstances = summary.reduce((n, c) => n + c.skipped.filter((x) => /could not be read/.test(x.reason || "")).length, 0);
  const notes = [];
  if (missingComponents.length) notes.push(missingComponents.length + " component(s) are used by instances but are not in this spec (" + missingComponents.slice(0, 8).map((m) => m.name).join(", ") + (missingComponents.length > 8 ? ", ..." : "") + "). Import will leave those instances out. Pass includeDependencies: true to export the ones that live in this file; the others must be exported from the file that owns them.");
  if (unresolvedTokens) notes.push(unresolvedTokens + " token binding(s) point to variables that are not in this file (usually an external library). Their resolved values are kept as literals, so the look is preserved, but the link to the token is lost. Export from the library file to keep the tokens.");
  if (unreadableInstances) notes.push(unreadableInstances + " instance(s) have a component this plugin cannot read (usually an external library). Import will leave them out and report the component as incomplete. Export from the library file, or detach those instances first.");
  return {
    directory: dir, specPath,
    tokens: { variables: spec.tokens.variables.length, textStyles: spec.tokens.textStyles.length },
    components: summary, errors, validation: check,
    fidelity: { complete: !errors.length && !unreadableInstances && !missingComponents.length, unresolvedTokens, unreadableInstances, missingComponents, notes },
  };
}

// ── import ───────────────────────────────────────────────────────────────────

export async function importDesignSystem(a, bridge) {
  const roots = allowedRoots();
  const { spec } = readSpecFile(a.specPath, roots);
  const check = validateSpec(spec);
  if (!check.ok) throw new Error("The spec is not valid: " + check.errors.join("; "));
  const sid = a.sessionId;
  const report = {
    tokens: { collectionsCreated: 0, variablesCreated: 0, variablesKept: 0, textStylesCreated: 0, textStylesKept: 0 },
    components: [], warnings: [],
  };
  const tokenNames = await importTokens(spec, bridge, sid, report);
  const styleNames = await importTextStyles(spec, bridge, sid, report);
  const lookups = buildLookups(await bridge.sendOperation("get_variables", {}, sid), await bridge.sendOperation("get_styles", {}, sid));
  await importComponents(spec, bridge, sid, { tokenNames, styleNames, lookups }, report);
  report.validationWarnings = check.warnings;
  const failed = report.components.filter((c) => c.status === "failed").map((c) => c.name);
  const incomplete = report.components.filter((c) => c.status === "incomplete").map((c) => c.name);
  const conflicts = report.components.filter((c) => c.conflict).map((c) => c.name);
  report.complete = failed.length === 0 && incomplete.length === 0 && conflicts.length === 0;
  report.failed = failed;                                  // could not be built (their partial nodes were removed)
  report.incomplete = incomplete;                          // built, but nested instances were left out
  report.conflicts = conflicts;                            // already in the file, and different
  return report;
}

// ── compare ──────────────────────────────────────────────────────────────────

export async function compareDesignSystem(a, bridge) {
  const roots = allowedRoots();
  const { spec, dir } = readSpecFile(a.specPath, roots);
  const threshold = a.threshold === undefined ? 0.005 : Number(a.threshold);
  if (!(threshold >= 0 && threshold <= 1)) throw new Error("threshold must be between 0 and 1 (share of differing pixels).");
  const tolerance = a.channelTolerance === undefined ? 8 : Number(a.channelTolerance);
  const sid = a.sessionId;
  const re = a.namePattern ? globToRegExp(String(a.namePattern).trim()) : null;

  const local = await bridge.sendOperation("get_local_components", {}, sid);
  const out = [];
  for (const name of Object.keys(spec.components || {})) {
    if (re && !re.test(name)) continue;
    const entry = spec.components[name];
    const snap = entry.snapshot;
    if (!snap) { out.push({ name, status: "no-snapshot" }); continue; }
    try {
      const snapPath = path.join(dir, snap.file);
      if (!isInside(dir, path.resolve(snapPath))) throw new Error("snapshot path escapes the spec folder");
      const sheetBuf = fs.readFileSync(snapPath);
      const sheetOk = sha256(sheetBuf) === snap.sha256;
      const sheet = decodePng(sheetBuf);

      // Find this component in the target file.
      const set = (local.componentSets || []).find((s) => s.name === name);
      const comp = (local.components || []).find((c) => c.name === name);
      if (!set && !comp) { out.push({ name, status: "missing", reason: "not found in this file" }); continue; }

      const sheetTrusted = Math.abs(sheet.width - Math.round(snap.setSize.w * snap.scale)) <= 2 && Math.abs(sheet.height - Math.round(snap.setSize.h * snap.scale)) <= 2;
      const variants = [];
      if (set) {
        const tree = await bridge.sendOperation("get_design", { id: set.id, depth: 1, detail: "minimal" }, sid);
        for (const k of ((tree && tree.tree && tree.tree.children) || [])) variants.push({ key: k.name, id: k.id });
      } else variants.push({ key: "default", id: comp.id });

      const cells = [];
      for (const v of variants) {
        const cell = snap.cells && snap.cells[v.key];
        if (!cell) { cells.push({ variant: v.key, status: "not-in-snapshot" }); continue; }
        if (!sheetTrusted) { cells.push({ variant: v.key, status: "unchecked", reason: "snapshot sheet size does not match the component set (effects bleeding past the bounds?)" }); continue; }
        const img = await bridge.sendOperation("export_image", { id: v.id, format: "PNG", scale: snap.scale }, sid);
        const now = decodePng(Buffer.from(img.base64, "base64"));
        const want = crop(sheet, cell.x * snap.scale, cell.y * snap.scale, cell.w * snap.scale, cell.h * snap.scale);
        const r = compareImages(want, now, { channelTolerance: tolerance });
        cells.push({
          variant: v.key,
          status: !r.sameSize ? "size-differs" : r.diffRatio <= threshold ? "match" : "differs",
          diffRatio: r.sameSize ? Math.round(r.diffRatio * 10000) / 10000 : undefined,
          expectedSize: r.sameSize ? undefined : r.a, actualSize: r.sameSize ? undefined : r.b,
        });
      }
      const missingVariants = Object.keys(snap.cells || {}).filter((k) => !variants.some((v) => v.key === k));
      const bad = cells.filter((c) => c.status === "differs" || c.status === "size-differs");
      out.push({
        name,
        status: bad.length || missingVariants.length ? "differs" : cells.some((c) => c.status === "unchecked") ? "unchecked" : "match",
        snapshotFileChanged: sheetOk ? undefined : true,
        missingVariants: missingVariants.length ? missingVariants : undefined,
        cells,
      });
    } catch (e) {
      out.push({ name, status: "error", error: e.message });
    }
  }
  const counts = {};
  for (const r of out) counts[r.status] = (counts[r.status] || 0) + 1;
  return { threshold, channelTolerance: tolerance, summary: counts, components: out };
}

// ── validate ─────────────────────────────────────────────────────────────────

export async function validateDesignSystem(a) {
  const { spec } = readSpecFile(a.specPath, allowedRoots());
  const r = validateSpec(spec);
  r.order = orderComponents(spec).order;
  return r;
}

// ── lint (read-only) ─────────────────────────────────────────────────────────

export async function lintDesignSystem(a, bridge) {
  const ids = Array.isArray(a.nodeIds) ? a.nodeIds.map(String) : [];
  if (!ids.length) throw new Error("lint needs nodeIds: the frames (screens) to check.");
  if (ids.length > 20) throw new Error("At most 20 frames per lint.");
  const sid = a.sessionId;
  const vars = await bridge.sendOperation("get_variables", {}, sid);
  const styles = await bridge.sendOperation("get_styles", {}, sid);
  const lookups = buildLookups(vars, styles);
  const local = await bridge.sendOperation("get_local_components", {}, sid);
  const known = new Set([
    ...(local.componentSets || []).map((s) => s.name),
    ...(local.components || []).filter((c) => !parseVariantName(c.name)).map((c) => c.name),
  ]);
  const frames = [];
  for (const id of ids) {
    const res = await bridge.sendOperation("get_design", { id, depth: 20, detail: "full" }, sid);
    const tree = res && res.tree ? res.tree : res;
    const norm = normalizeNode(tree, lookups, newReport(), "", false, true);
    frames.push({ id, name: tree.name, ...lintTree(norm, { known }) });
  }
  return { knownComponents: known.size, frames };
}

export async function designSystem(args, bridge) {
  const a = args || {};
  switch (a.action) {
    case "lint":     return lintDesignSystem(a, bridge);
    case "export":   return exportDesignSystem(a, bridge);
    case "import":   return importDesignSystem(a, bridge);
    case "compare":  return compareDesignSystem(a, bridge);
    case "validate": return validateDesignSystem(a);
    default: throw new Error('action must be "export", "import", "compare", "validate" or "lint".');
  }
}

export { variantName };
