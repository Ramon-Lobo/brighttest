<script>
  import { studio, treeStore } from './store.svelte.js';
  import { ROW_H, kidFlags, flattenVisible, windowRange, expandAncestors } from './hierarchyrows.js';

  let q = $state('');
  let overrides = $state.raw({}); // path -> true (collapsed) / false (expanded); absent = depth default
  let scroller = $state(); // .scroll element
  let scrollTop = $state(0);
  let viewH = $state(600);

  const hit = (n) => {
    const s = `${n.subtype} ${n.id || ''} ${n.text || ''}`.toLowerCase();
    return s.includes(q.trim().toLowerCase());
  };
  const matches = $derived.by(() => (q.trim() ? treeStore.nodes.filter(hit) : null));

  const hasKids = $derived(kidFlags(treeStore.nodes));
  // One list of rows for either mode: filtered matches are flat, the tree is the expanded branches only.
  const rows = $derived(
    matches ? matches.map((n) => ({ node: n, depth: 0, kids: false, collapsed: false })) : flattenVisible(treeStore.nodes, hasKids, overrides),
  );
  const win = $derived(windowRange({ scrollTop, viewportH: viewH, total: rows.length }));
  const shown = $derived(rows.slice(win.start, win.end));

  const pick = (n) => (studio.selectedPath = n.path);
  const inspect = (n) => { studio.selectedPath = n.path; studio.nodeView = 'state'; studio.openTab = 'node'; };
  const hover = (n) => (studio.hoverPath = n.path);
  const unhover = (n) => { if (studio.hoverPath === n.path) studio.hoverPath = null; };
  const toggle = (r) => (overrides = { ...overrides, [r.node.path]: !r.collapsed });

  // Scroll the selected node into view. A node picked on the monitor is usually buried deep and inside
  // collapsed ancestors, so reveal it first: paths are slash-joined indices ("0/3/2"), and every proper
  // prefix is an ancestor, so expanding the prefixes is enough. If a filter is hiding it, drop the filter.
  // Rows are windowed, so the target may not be in the DOM: scroll by row index instead of querying for it.
  function reveal() {
    const path = studio.selectedPath;
    if (!path) return;

    if (matches && !matches.some((n) => n.path === path)) q = '';
    overrides = expandAncestors(path, overrides);

    const idx = rows.findIndex((r) => r.node.path === path);
    if (idx < 0 || !scroller) return;
    scroller.scrollTop = Math.max(0, idx * ROW_H - viewH / 2 + ROW_H / 2);
    scrollTop = scroller.scrollTop;
  }
</script>

<div class="tree">
  <div class="head">
    <input class="search" placeholder="filter by id / text / subtype…" bind:value={q} />
    <button class="reveal" onclick={reveal} disabled={!studio.selectedPath}
      title={studio.selectedPath ? 'scroll to the selected node (expands its ancestors)' : 'select a node first — click one on the monitor'}>
      ⤓ selected
    </button>
  </div>
  {#if treeStore.warnings.length}
    <p class="warn" data-testid="tree-warnings" title={treeStore.warnings.join('\n')}>{treeStore.warnings.length} unparsed {treeStore.warnings.length === 1 ? 'tag' : 'tags'} dropped from this tree</p>
  {/if}
  <div class="scroll" bind:this={scroller} bind:clientHeight={viewH}
    onscroll={(e) => (scrollTop = e.currentTarget.scrollTop)}>
    {#if matches && !matches.length}<p class="empty">no matches</p>{/if}
    <div class="spacer" style="height:{rows.length * ROW_H}px">
      <div class="window" style="transform:translateY({win.start * ROW_H}px)">
        {#each shown as r (r.node.path)}
          {#if matches}
            <button class="row" class:sel={r.node.path === studio.selectedPath} style="padding-left:8px;height:{ROW_H}px" data-path={r.node.path}
              onclick={() => pick(r.node)} onmouseenter={() => hover(r.node)} onmouseleave={() => unhover(r.node)}>
              {@render label(r.node)}
            </button>
          {:else}
            {@render line(r)}
          {/if}
        {/each}
      </div>
    </div>
  </div>
</div>

{#snippet label(n)}
  <span class="sub">{n.subtype}</span>
  {#if n.id}<span class="id">#{n.id}</span>{/if}
  {#if n.text}<span class="txt">“{n.text}”</span>{/if}
  {#if n.focused}<span class="foc" title="focused"></span>{/if}
{/snippet}

{#snippet line(r)}
  {@const n = r.node}
  <div class="line" class:sel={n.path === studio.selectedPath} class:hov={n.path === studio.hoverPath}
    data-path={n.path} style="padding-left:{6 + r.depth * 13}px;height:{ROW_H}px">
    {#if r.kids}
      <button class="caret" class:closed={r.collapsed} aria-label="toggle" onclick={() => toggle(r)}>▸</button>
    {:else}<span class="caret ph"></span>{/if}
    <button class="rowbtn" onclick={() => pick(n)} onmouseenter={() => hover(n)} onmouseleave={() => unhover(n)}>
      {@render label(n)}
    </button>
    <button class="stbtn" data-testid="tree-node-state" title="inspect this node's state" onclick={() => inspect(n)}>state</button>
  </div>
{/snippet}

<style>
  .tree { display: flex; flex-direction: column; height: 100%; min-height: 0; gap: 8px; }
  .head { display: flex; gap: 6px; align-items: stretch; }
  .search { flex: 1; min-width: 0; background: #10131c; color: var(--color-text); border: 1px solid var(--color-line2); border-radius: 8px; padding: 6px 10px; font-size: 12px; font-family: var(--font-mono); }
  .warn { margin: 0; font-size: 11px; color: #e0b050; }
  .search:focus { outline: none; border-color: var(--color-violet); }
  .reveal {
    flex: none; background: var(--color-panel2); color: var(--color-text); border: 1px solid var(--color-line2);
    border-radius: 8px; padding: 6px 10px; font-size: 12px; cursor: pointer; white-space: nowrap;
  }
  .reveal:hover:not(:disabled) { border-color: var(--color-violet); color: #cfc9ff; }
  .reveal:disabled { opacity: .45; cursor: default; }
  .scroll { overflow: auto; min-height: 0; flex: 1; margin: 0 -6px; }
  .spacer { position: relative; min-width: max-content; }
  .window { will-change: transform; }
  .empty { color: var(--color-haze); font-size: 12px; padding: 6px 10px; }
  /* flat filtered list uses a plain button row */
  .row {
    display: flex; align-items: center; gap: 6px; width: 100%; text-align: left; background: transparent;
    border: none; cursor: pointer; color: var(--color-haze); font-family: var(--font-mono); font-size: 12px;
    padding: 0 8px; border-radius: 6px; white-space: nowrap; box-sizing: border-box;
  }
  .row:hover { background: #171b28; color: var(--color-text); }
  .row.sel { background: rgba(124,108,255,.16); color: #cfc9ff; }

  /* tree row = caret button + label button, siblings (no nested interactives) */
  .line { display: flex; align-items: center; gap: 4px; border-radius: 6px; box-sizing: border-box; overflow: hidden; }
  .line:hover, .line.hov { background: #171b28; }
  .line.sel { background: rgba(124,108,255,.16); }
  .rowbtn {
    display: flex; align-items: center; gap: 6px; flex: 1; min-width: 0; text-align: left; background: transparent;
    border: none; cursor: pointer; color: var(--color-haze); font-family: var(--font-mono); font-size: 12px;
    padding: 3px 6px 3px 0; white-space: nowrap;
  }
  .line:hover .rowbtn, .line.sel .rowbtn { color: var(--color-text); }
  .line.sel .rowbtn { color: #cfc9ff; }
  .stbtn { flex: none; background: transparent; border: 1px solid var(--color-line); border-radius: 6px; color: #b7c0ff; font-size: 11px; padding: 0 6px; cursor: pointer; opacity: 0; margin-right: 4px; }
  .line:hover .stbtn, .line.sel .stbtn { opacity: 1; }
  .stbtn:hover { border-color: var(--color-violet); }
  .caret { background: transparent; border: none; cursor: pointer; color: #5b6178; width: 14px; padding: 0; transition: transform .1s; }
  .caret.closed { transform: rotate(-90deg); }
  .caret.ph { visibility: hidden; cursor: default; }
  .sub { color: var(--color-text); }
  .id { color: var(--color-violet); }
  .txt { color: var(--color-haze); overflow: hidden; text-overflow: ellipsis; }
  .foc { width: 6px; height: 6px; border-radius: 50%; background: var(--color-amber); box-shadow: 0 0 6px var(--color-amber); margin-left: 2px; }
</style>
