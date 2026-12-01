// The Hierarchy panel as a flat, windowed list. Pure, so it is unit tested.
// The tree arrives as a flat DFS-ordered node list ({ path, depth, ... }); only expanded branches contribute rows,
// and only the rows inside the scroll window (plus a little overscan) are rendered.
export const ROW_H = 22;          // px, fixed: every row is exactly this tall so the window is plain arithmetic
export const OVERSCAN = 6;        // extra rows rendered above and below the viewport
export const COLLAPSE_DEPTH = 3;  // branches at this depth or deeper start collapsed; a click expands them

// hasKids[i] is true when node i is followed by a deeper node (DFS order makes that the first child).
export function kidFlags(nodes) {
  const out = new Array(nodes.length);
  for (let i = 0; i < nodes.length; i++) out[i] = i + 1 < nodes.length && nodes[i + 1].depth > nodes[i].depth;
  return out;
}

// Explicit user choice (true = collapsed, false = expanded) wins; otherwise deep branches start collapsed.
export function isCollapsed(node, overrides) {
  const o = overrides && overrides[node.path];
  return o === undefined ? node.depth >= COLLAPSE_DEPTH : !!o;
}

// Rows for the expanded part of the tree: [{ node, depth, kids, collapsed }].
export function flattenVisible(nodes, hasKids, overrides) {
  const rows = [];
  let skipBelow = -1; // while >= 0, skip nodes deeper than this depth (inside a collapsed branch)
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (skipBelow >= 0) {
      if (n.depth > skipBelow) continue;
      skipBelow = -1;
    }
    const kids = hasKids[i];
    const collapsed = kids && isCollapsed(n, overrides);
    rows.push({ node: n, depth: n.depth, kids, collapsed });
    if (collapsed) skipBelow = n.depth;
  }
  return rows;
}

// The slice [start, end) of `total` rows to render for a scroll position and viewport height.
/** @param {{ scrollTop: number, viewportH: number, total: number, rowH?: number, overscan?: number }} o */
export function windowRange({ scrollTop, viewportH, total, rowH = ROW_H, overscan = OVERSCAN }) {
  const first = Math.floor(Math.max(0, scrollTop) / rowH);
  const last = Math.ceil((Math.max(0, scrollTop) + Math.max(0, viewportH)) / rowH);
  return { start: Math.min(total, Math.max(0, first - overscan)), end: Math.min(total, last + overscan) };
}

// Overrides that expand every proper ancestor of `path` (paths are slash-joined indices, "0/3/2").
export function expandAncestors(path, overrides) {
  const next = { ...overrides };
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) next[parts.slice(0, i).join('/')] = false;
  return next;
}
