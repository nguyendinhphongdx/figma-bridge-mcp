// Design lint: does a screen use the design system, or does it hardcode values and
// redraw components? Pure over normalised nodes (design-spec.js `normalizeNode`
// output), so it is tested without Figma. Read-only.
//
// Rules (each finding has `rule`, `path`, `name`):
//   hardcoded-fill / hardcoded-stroke  a visible colour that is not bound to a variable
//   text-without-style                 TEXT not tied to a text style
//   redrawn-component                  a FRAME/GROUP named like a known component, not an instance of it
//   handmade-component (warning)       a filled, rounded FRAME holding exactly one TEXT: probably a hand-drawn button/chip/tag
//   overlapping-siblings (warning)     two children of a frame without auto-layout that partly cover each other
//                                      (typical of hand-set x/y); full containment (a background) is fine
//   unknown-component                  an INSTANCE whose component is not in this file's local components
//
// A node inside an instance is the component's own business and is not walked
// (normalised instances carry no children).

const DRAWN = new Set(["FRAME", "GROUP", "COMPONENT"]);

const OVERLAP_MIN_PX = 4;        // overlaps thinner than this are rounding noise
const OVERLAP_MIN_RATIO = 0.05;  // intersection / smaller box

function overlapOf(a, b) {
  const ix = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const iy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (ix < OVERLAP_MIN_PX || iy < OVERLAP_MIN_PX) return null;
  const inter = ix * iy, smaller = Math.min(a.w * a.h, b.w * b.h);
  if (!(smaller > 0)) return null;
  // One box fully inside the other is layering (background, badge on an avatar), not a collision.
  const contains = (o, i) => i.x >= o.x && i.y >= o.y && i.x + i.w <= o.x + o.w && i.y + i.h <= o.y + o.h;
  if (contains(a, b) || contains(b, a)) return null;
  const ratio = inter / smaller;
  return ratio >= OVERLAP_MIN_RATIO ? ratio : null;
}

export function lintTree(root, { known = new Set() } = {}) {
  const findings = [];
  const hex = new Map();                                   // hex -> count
  const add = (rule, n, path, extra) => findings.push({ rule, path, name: n.name || n.type, ...extra });

  (function walk(n, path, isRoot) {
    if (n.fill !== undefined && n.fillOpacity !== 0 && !(n.tokens && n.tokens.fill)) {
      add("hardcoded-fill", n, path, { value: n.fill });
      hex.set(n.fill, (hex.get(n.fill) || 0) + 1);
    }
    if (n.stroke !== undefined && !(n.tokens && n.tokens.stroke)) {
      add("hardcoded-stroke", n, path, { value: n.stroke });
      hex.set(n.stroke, (hex.get(n.stroke) || 0) + 1);
    }
    if (n.type === "TEXT" && !n.textStyle) add("text-without-style", n, path);
    if (n.type === "INSTANCE") {
      const ref = n.instance && n.instance.ref;
      if (ref && known.size && !known.has(ref)) add("unknown-component", n, path, { ref });
    } else if (!isRoot && DRAWN.has(n.type) && n.name && known.has(n.name)) {
      add("redrawn-component", n, path, { component: n.name });
    } else if (!isRoot && n.type === "FRAME" && n.fill !== undefined && n.fillOpacity !== 0 && n.radius
      && n.children && n.children.length === 1 && n.children[0].type === "TEXT") {
      add("handmade-component", n, path, { severity: "warning", hint: "looks like a hand-drawn button/chip; use an instance of a component" });
    }
    const free = !(n.layout && n.layout.mode && n.layout.mode !== "NONE");
    const kids = n.children || [];
    if (free && kids.length > 1) {
      const boxed = kids.map((c, i) => ({ c, i })).filter(({ c }) => [c.x, c.y, c.w, c.h].every((v) => typeof v === "number"));
      for (let p = 0; p < boxed.length; p++) for (let q = p + 1; q < boxed.length; q++) {
        const r = overlapOf(boxed[p].c, boxed[q].c);
        if (r) add("overlapping-siblings", boxed[p].c, path + "/" + boxed[p].i, { severity: "warning", with: boxed[q].c.name || boxed[q].c.type, withPath: path + "/" + boxed[q].i, overlap: Math.round(r * 100) / 100, hint: "position was set by hand and the two nodes collide; put them in an auto-layout frame" });
      }
    }
    kids.forEach((c, i) => walk(c, path + "/" + i, false));
  })(root, "", true);

  const counts = {};
  for (const f of findings) counts[f.rule] = (counts[f.rule] || 0) + 1;
  const hardcodedColours = [...hex.entries()].sort((a, b) => b[1] - a[1]).map(([value, uses]) => ({ value, uses }));
  return { findings, summary: counts, hardcodedColours };
}
