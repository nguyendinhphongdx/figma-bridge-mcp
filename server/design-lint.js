// Design lint: does a screen use the design system, or does it hardcode values and
// redraw components? Pure over normalised nodes (design-spec.js `normalizeNode`
// output), so it is tested without Figma. Read-only.
//
// Rules (each finding has `rule`, `path`, `name`):
//   hardcoded-fill / hardcoded-stroke  a visible colour that is not bound to a variable
//   text-without-style                 TEXT not tied to a text style
//   redrawn-component                  a FRAME/GROUP named like a known component, not an instance of it
//   handmade-component (warning)       a filled, rounded FRAME holding exactly one TEXT: probably a hand-drawn button/chip/tag
//   unknown-component                  an INSTANCE whose component is not in this file's local components
//
// A node inside an instance is the component's own business and is not walked
// (normalised instances carry no children).

const DRAWN = new Set(["FRAME", "GROUP", "COMPONENT"]);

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
    (n.children || []).forEach((c, i) => walk(c, path + "/" + i, false));
  })(root, "", true);

  const counts = {};
  for (const f of findings) counts[f.rule] = (counts[f.rule] || 0) + 1;
  const hardcodedColours = [...hex.entries()].sort((a, b) => b[1] - a[1]).map(([value, uses]) => ({ value, uses }));
  return { findings, summary: counts, hardcodedColours };
}
