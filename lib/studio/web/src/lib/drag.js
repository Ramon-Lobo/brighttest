// Pointer-to-cell maths for the tile grid. Pure: no DOM. TileGrid measures the grid once at drag start and feeds the
// numbers here; the layout itself is changed only through layout.js.
import { COLS, GAP, ROW_H, move, resize } from './layout.js'

export const NARROW_PX = 960 // under this the grid is one column and drag and resize are off
export const THRESHOLD_PX = 4 // pointer travel that separates a click from a drag

export function isNarrow(width) {
  return width > 0 && width < NARROW_PX
}
export function pastThreshold(dx, dy) {
  return Math.hypot(dx, dy) >= THRESHOLD_PX
}

// Cell pitch for a grid of the given content width (12 columns, 12 px gap, 32 px rows).
export function metrics(width) {
  const colW = Math.max(1, (width - GAP * (COLS - 1)) / COLS)
  return { colW, stepX: colW + GAP, stepY: ROW_H + GAP }
}

// Pointer travel in pixels to whole cells.
export function cellDelta(m, dx, dy) {
  return { cx: Math.round(dx / m.stepX), cy: Math.round(dy / m.stepY) }
}

// The layout while a drag is under way: `start` is the tile as it was at pointer down, `mode` is 'move' or 'resize'.
// Both clamp (bounds, minimum sizes) and settle through layout.js, so the result is always a valid layout.
/** @param {{ layout: object[], id: string, start: object, mode: 'move'|'resize', m: object, dx: number, dy: number, registry: object }} o */
export function dragPreview({ layout, id, start, mode, m, dx, dy, registry }) {
  const { cx, cy } = cellDelta(m, dx, dy)
  return mode === 'resize'
    ? resize({ layout, id, w: start.w + cx, h: start.h + cy, registry })
    : move({ layout, id, x: start.x + cx, y: start.y + cy, registry })
}

// Keyboard and menu steps: one cell per press; Shift resizes.
export function keyStep(key, shift) {
  const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key]
  if (!d) return null
  return shift ? { dx: 0, dy: 0, dw: d[0], dh: d[1] } : { dx: d[0], dy: d[1], dw: 0, dh: 0 }
}

// Apply one step to a tile through layout.js.
export function stepTile(layout, id, step, registry) {
  const t = layout.find((o) => o.id === id)
  if (!t || !step) return layout
  if (step.dw || step.dh) return resize({ layout, id, w: t.w + step.dw, h: (t.hOpen || t.h) + step.dh, registry })
  return move({ layout, id, x: t.x + step.dx, y: t.y + step.dy, registry })
}

// Splitter maths (STUDIO-NETD-T2), shared by any two-pane split. `pct` is the first pane's share of the container in
// percent; `lim` is { min, max } in percent. Pure: no DOM.
export const SPLIT_STEP = 5 // percent per arrow press

export function clampPct(pct, lim) {
  const n = Number.isFinite(pct) ? pct : 50
  return Math.min(lim.max, Math.max(lim.min, n))
}

// Limits for a container of `total` px: the first pane keeps at least `minA` px and `minAPct` percent, the second at
// least `minB` px. When both cannot hold, the first pane's minimum wins and the second shrinks.
export function splitLimits(total, minA, minB, minAPct = 0) {
  if (!(total > 0)) return { min: 0, max: 100 }
  const min = Math.min(100, Math.max(minAPct, (minA / total) * 100))
  const max = Math.max(min, 100 - (minB / total) * 100)
  return { min, max }
}

// Pointer position along the split axis to a percentage of the container.
export function pctFromPointer(pos, start, total) {
  return total > 0 ? ((pos - start) / total) * 100 : 50
}

// Keyboard on a splitter: arrows move one step (the arrow along the axis; the other axis is ignored), Home and End go
// to the limits. Returns the new percentage, or null when the key is not for the splitter.
export function splitKey(key, pct, lim, vertical = false) {
  const less = vertical ? 'ArrowUp' : 'ArrowLeft'
  const more = vertical ? 'ArrowDown' : 'ArrowRight'
  if (key === less) return clampPct(pct - SPLIT_STEP, lim)
  if (key === more) return clampPct(pct + SPLIT_STEP, lim)
  if (key === 'Home') return lim.min
  if (key === 'End') return lim.max
  return null
}
