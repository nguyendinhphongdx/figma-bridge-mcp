// figma_export_files: export nodes through the plugin, then decode and write the
// files here, so the model gets paths back instead of megabytes of base64.
//
// This tool writes to disk, so it is the one place where untrusted input (node
// names come from the Figma file, the directory from the model) reaches the
// filesystem. Everything that decides *where* and *as what* a file is written
// lives in the small pure helpers below, covered by scripts/test-export-files.mjs.
import fs from "node:fs";
import path from "node:path";

export const MAX_FILES = 50;
const FORMATS = { png: "PNG", jpg: "JPG", svg: "SVG" };
const EXPORTABLE_TYPES = new Set(["FRAME", "COMPONENT", "COMPONENT_SET", "INSTANCE", "SECTION", "GROUP"]);
const IS_WIN = process.platform === "win32";

// ── Names ───────────────────────────────────────────────────────────────────

/** "Danh sách Workspace/Mockup" -> "danh-sach-workspace-mockup" */
export function slugify(input, max = 80) {
  let s = String(input == null ? "" : input)
    .normalize("NFD").replace(/[̀-ͯ]/g, "")   // strip diacritics
    .replace(/đ/gi, "d")                                 // not decomposed by NFD
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  if (!s) s = "export";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(s)) s = "_" + s;   // reserved on Windows
  return s;
}

/**
 * Final file name. The extension always comes from `format`, never from the
 * caller. A caller-supplied name may not carry a path: reject rather than
 * silently reinterpret it.
 */
export function buildFileName(base, format, { fromCaller = false } = {}) {
  const ext = format === "jpg" ? "jpg" : format;
  let b = String(base == null ? "" : base);
  if (fromCaller) {
    if (/[\\/\0]/.test(b) || b.includes("..")) throw new Error('Invalid fileName "' + b + '": must not contain path separators or "..".');
    b = b.replace(/\.(png|jpe?g|svg)$/i, "");
  }
  return slugify(b) + "." + ext;
}

/** Two nodes called "Home" must not overwrite each other: Home.png, Home-2.png. */
export function dedupeNames(names) {
  const seen = new Map();
  return names.map((n) => {
    const dot = n.lastIndexOf(".");
    const stem = n.slice(0, dot), ext = n.slice(dot);
    const key = (IS_WIN ? n.toLowerCase() : n);
    const count = (seen.get(key) || 0) + 1;
    seen.set(key, count);
    return count === 1 ? n : stem + "-" + count + ext;
  });
}

/** Anchored, case-insensitive wildcard: "Workspace/*" matches "Workspace/Home". */
export function globToRegExp(pattern) {
  const escaped = String(pattern).split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp("^" + escaped + "$", "i");
}

// ── Where files may go ──────────────────────────────────────────────────────

// Resolve symlinks of the deepest part of `p` that exists, then re-append the
// rest, so a path is judged by where it really lands even if it is not created yet.
function realpathDeepest(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest.reverse());
    } catch (e) {
      if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function isInside(root, target) {
  const norm = (s) => (IS_WIN ? s.toLowerCase() : s);
  const rel = path.relative(norm(root), norm(target));
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

/** Default root is ./figma-exports under the MCP client's working directory; FIGMA_EXPORT_ROOTS adds more. */
export function allowedRoots(env = process.env, cwd = process.cwd()) {
  const roots = [path.resolve(cwd, "figma-exports")];
  for (const r of String(env.FIGMA_EXPORT_ROOTS || "").split(path.delimiter)) {
    if (r.trim()) roots.push(path.resolve(r.trim()));
  }
  return roots.map(realpathDeepest);
}

/** Returns the directory to write into, or throws. `outputDir` omitted -> the default root. */
export function resolveOutputDir(outputDir, roots = allowedRoots()) {
  if (outputDir == null || outputDir === "") return roots[0];
  const raw = String(outputDir);
  if (raw.includes("\0")) throw new Error("outputDir contains an invalid character.");
  if (IS_WIN && /^[\\/]{2}/.test(raw)) throw new Error("outputDir must not be a UNC or device path.");
  if (!path.isAbsolute(raw)) throw new Error("outputDir must be an absolute path (or omitted to use " + roots[0] + ").");
  const real = realpathDeepest(raw);
  if (!roots.some((r) => isInside(r, real))) {
    throw new Error("outputDir is outside the allowed export folders: " + roots.join(", ") +
      ". Add a folder with the FIGMA_EXPORT_ROOTS environment variable.");
  }
  return real;
}

/** Write without following a planted symlink; refuse to replace a file unless asked. */
export function writeFileSafe(dir, name, data, overwrite) {
  const full = path.join(dir, name);
  if (overwrite) {
    try {
      if (fs.lstatSync(full).isSymbolicLink()) throw new Error("refusing to overwrite a symbolic link");
    } catch (e) { if (e.code !== "ENOENT") throw e; }
    fs.writeFileSync(full, data);
  } else {
    try { fs.writeFileSync(full, data, { flag: "wx" }); }   // atomic create-new: no check-then-write race
    catch (e) { if (e.code === "EEXIST") throw new Error("already exists (pass overwrite: true to replace it)"); throw e; }
  }
  return full;
}

// ── The tool ────────────────────────────────────────────────────────────────

/**
 * @param args   tool arguments (nodeIds | namePattern, outputDir, scale, format, fileNames, overwrite)
 * @param bridge anything with sendOperation(op, params, sessionId)
 */
export async function exportFiles(args, bridge) {
  const a = args || {};
  const format = String(a.format || "png").toLowerCase();
  if (!FORMATS[format]) throw new Error('format must be "png", "jpg" or "svg".');
  const scale = a.scale === undefined ? 2 : Number(a.scale);
  if (!(scale >= 0.1 && scale <= 4)) throw new Error("scale must be between 0.1 and 4.");
  const overwrite = a.overwrite === true;
  const hasIds = Array.isArray(a.nodeIds) && a.nodeIds.length > 0;
  const hasPattern = typeof a.namePattern === "string" && a.namePattern.trim() !== "";
  if (hasIds === hasPattern) throw new Error("Provide exactly one of nodeIds or namePattern.");
  if (a.fileNames !== undefined && !Array.isArray(a.fileNames)) throw new Error("fileNames must be an array.");

  const roots = allowedRoots();
  let dir = resolveOutputDir(a.outputDir, roots);
  fs.mkdirSync(dir, { recursive: true });
  dir = fs.realpathSync.native(dir);                       // re-check after creation: a junction may have appeared
  if (!roots.some((r) => isInside(r, dir))) throw new Error("outputDir resolves outside the allowed export folders.");

  const sid = a.sessionId;
  // 1) Decide what to export.
  let targets, truncated = false, skipped = 0;
  if (hasPattern) {
    const re = globToRegExp(a.namePattern.trim());
    const found = await bridge.sendOperation("search_nodes", { namePattern: a.namePattern.trim().replace(/\*+$/, "*"), limit: 500 }, sid);
    const hits = ((found && found.results) || []).filter((n) => EXPORTABLE_TYPES.has(n.type) && re.test(n.name));
    if (!hits.length) throw new Error('No frame on the current page matches "' + a.namePattern + '".');
    truncated = hits.length > MAX_FILES;
    skipped = Math.max(0, hits.length - MAX_FILES);
    targets = hits.slice(0, MAX_FILES).map((n) => ({ id: n.id, name: n.name }));
  } else {
    if (a.nodeIds.length > MAX_FILES) throw new Error("At most " + MAX_FILES + " nodes per call.");
    targets = a.nodeIds.map((id) => ({ id: String(id), name: null }));
  }
  if (a.fileNames && a.fileNames.length !== targets.length) {
    throw new Error("fileNames has " + a.fileNames.length + " entries but " + targets.length + " nodes are being exported.");
  }

  // 2) Export one by one (each export moves the viewport and is slow; keep it sequential).
  const files = [], errors = [];
  const exported = [];
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    try {
      let buf, name = t.name, width, height;
      if (format === "svg") {
        const r = await bridge.sendOperation("export_svg", { id: t.id }, sid);
        if (!r || typeof r.svg !== "string") throw new Error("plugin returned no SVG");
        buf = Buffer.from(r.svg, "utf8"); width = r.width; height = r.height;
        if (name == null) { try { name = (await bridge.sendOperation("get_node_detail", { id: t.id }, sid)).name; } catch { /* fall back to id */ } }
      } else {
        const r = await bridge.sendOperation("export_image", { id: t.id, format: FORMATS[format], scale }, sid);
        if (!r || !r.base64) throw new Error("plugin returned no image data");
        buf = Buffer.from(r.base64, "base64"); width = r.width; height = r.height;
        if (name == null) name = r.nodeName;
      }
      if (!buf.length) throw new Error("exported file is empty");
      const caller = a.fileNames ? a.fileNames[i] : undefined;
      const fileName = caller !== undefined
        ? buildFileName(caller, format, { fromCaller: true })
        : buildFileName(name || t.id, format);
      exported.push({ t, name, buf, width, height, fileName });
    } catch (e) {
      errors.push({ nodeId: t.id, name: t.name, error: e.message });
    }
  }

  // 3) Write, with unique names inside this call.
  const unique = dedupeNames(exported.map((x) => x.fileName));
  exported.forEach((x, i) => {
    try {
      const full = writeFileSafe(dir, unique[i], x.buf, overwrite);
      files.push({ nodeId: x.t.id, name: x.name, path: full, bytes: x.buf.length, width: x.width, height: x.height, format });
    } catch (e) {
      errors.push({ nodeId: x.t.id, name: x.name, error: unique[i] + ": " + e.message });
    }
  });

  return { directory: dir, files, errors, truncated, skipped };
}
