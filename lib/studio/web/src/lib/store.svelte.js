// Shared reactive studio state (Svelte 5 runes in a module).
import { loadOverlay } from './treepolicy.js';
import { load as loadLayout, save as saveLayout } from './layout.js';
import { inspectRegistry, INSPECT_KEY } from './tiles.js';

const store = typeof localStorage === 'undefined' ? null : localStorage;

export const studio = $state({
  device: null,          // { model, firmware, ... }
  scene: { w: 1920, h: 1080 },
  appState: null,        // { present, state, error } from the app's __bt_state snapshot
  agent: null,           // { present, seq, error, layers: {name: {state, truncated}} } from __bt_agent (read-only)
  selectedPath: null,    // pinned node path
  hoverPath: null,       // hovered node path
  probe: null,           // selector being tested in the playground (highlighted on the monitor)
  runHighlight: null,    // selector of the step currently running
  live: true,
  overlay: loadOverlay(store), // node outlines on the picture; remembered per browser
  stateFallback: false,  // the State tab is showing the read-only app state from the tree
  showAll: false,        // include nodes with no id/text/focus (structural containers)
  showOffscreen: false,  // include nodes the device isn't drawing (hidden, transparent, clipped away)
  status: '',
  leaseInfo: null,       // last /api/lease status, always kept fresh (the header badge and queue view)
  everHeld: false,       // Studio has held the device in this session (the button says "back" after a loss)
  lease: null,           // set while another holder has the device (423): { error, lease }
  layout: loadLayout(store, INSPECT_KEY, inspectRegistry), // Inspect tiles; per browser, saved on every committed change
  page: 'inspect',
  nodeView: 'fields',    // Node tab view: fields (ECP) or state (agent get/set); kept for the session
  openTab: null,         // set by Tree row / context menu to ask App to switch the inspector tab
});

// The resolved tree from /api/tree. Held raw (not a deep proxy): thousands of nodes are replaced wholesale on change
// and never mutated in place, so a deep proxy would only cost CPU. Reactivity is on reassigning `treeStore.nodes`.
class TreeStore { nodes = $state.raw([]); warnings = $state.raw([]); }
export const treeStore = new TreeStore();

export function selectedNode() {
  return treeStore.nodes.find((n) => n.path === studio.selectedPath) || null;
}

// Commit a layout (drop, resize end, menu action): keep it and save it after 300 ms of quiet. Never called mid-drag.
let saveTimer = null;
export function commitLayout(next) {
  studio.layout = next;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { if (store) saveLayout({ storage: store, key: INSPECT_KEY, layout: studio.layout, registry: inspectRegistry }); }, 300);
}
