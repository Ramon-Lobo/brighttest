<script>
  import { studio } from '../store.svelte.js';
  import { api } from '../api.js';
  import LeaseBoard from '../LeaseBoard.svelte';
  import { onMount } from 'svelte';
  let { onconnected, askPassword } = $props();

  const dev = $derived(studio.device);
  let list = $state([]);
  let cached = $state([]); // the device cache, listed on open so a device-less Studio can connect without a scan
  // Discovered devices first; cached ones the scan did not find (or before any scan) follow.
  const rows = $derived([...list, ...cached.filter((c) => !list.some((d) => d.host === c.host))]);
  let scanning = $state(false);
  let msg = $state('');
  let connecting = $state(null); // host being connected

  // The lease board: polled every 3 s only while this page is mounted; leaving the page clears the timer.
  let board = $state(null);
  let boardError = $state('');
  onMount(() => {
    let alive = true;
    api.cachedDevices().then((c) => { if (alive && Array.isArray(c)) cached = c; }).catch(() => {});
    let busy = false;
    const load = async () => {
      if (busy) return; // skip a tick while the last request is still in flight
      busy = true;
      try { const b = await api.leaseBoard(); if (alive) { board = b; boardError = ''; } }
      catch (e) { if (alive) boardError = 'lease board unavailable'; }
      finally { busy = false; }
    };
    load();
    const timer = setInterval(load, 3000);
    return () => { alive = false; clearInterval(timer); };
  });

  async function scan() {
    scanning = true; msg = '';
    try { list = await api.discover(); if (!list.length) msg = 'No Rokus found on this network.'; }
    catch { msg = 'discovery failed'; } finally { scanning = false; }
  }

  async function connect(d) {
    let password = null;
    if (!d.hasPassword) {
      password = await askPassword(d);
      if (password == null) return; // cancelled
    }
    connecting = d.host; msg = '';
    try {
      const r = await api.connect(d.host, password);
      if (r.error) msg = r.error;
      else { await onconnected?.(); await scan(); }
    } catch (e) { msg = e.message; } finally { connecting = null; }
  }
</script>

<div class="page" data-testid="page-devices">
  <div class="phead"><h1>Devices</h1><button class="ghost" data-testid="devices-discover" aria-label="Discover devices" onclick={scan} disabled={scanning}>{scanning ? 'Scanning…' : 'Discover'}</button></div>

  <div class="current" data-testid="device-current" role="status" aria-label="Connected device">
    <span class="dot" class:on={dev?.connected}></span>
    {#if dev?.connected}
      <div><div class="model">{dev.model}</div><div class="meta">{dev.host} · fw {dev.firmware}</div></div>
      <span class="badge">connected</span>
    {:else}
      <div><div class="model">No device connected</div><div class="meta">Discover a Roku below, or pass <code>--host</code> / set <code>ROKU_HOST</code>.</div></div>
    {/if}
  </div>

  {#if dev?.connected}<p class="hint"><button class="link" data-testid="devices-dev-channel" onclick={() => (studio.page = 'builds')}>Dev channel: see Builds</button></p>{/if}

  {#if msg}<p class="msg" data-testid="devices-message" role="status">{msg}</p>{/if}

  {#if rows.length}
    <div class="eyebrow">cached and on this network</div>
    <ul data-testid="device-list" aria-label="Cached and discovered devices">
      {#each rows as d}
        <li data-testid="device-row">
          <span class="ddot" class:on={d.host === dev?.host && dev?.connected}></span>
          <div class="dinfo"><span class="dname">{d.name || d.host}</span><span class="dmeta">{d.model ? `${d.model} · ` : ''}{d.host}</span></div>
          {#if d.hasPassword}<span class="cached">password cached</span>{/if}
          <button class="connect" data-testid="device-connect" aria-label="Connect to {d.name || d.host}" onclick={() => connect(d)} disabled={connecting === d.host}>
            {connecting === d.host ? 'Connecting…' : d.host === dev?.host && dev?.connected ? 'Reconnect' : 'Connect'}
          </button>
        </li>
      {/each}
    </ul>
  {:else if !scanning}
    <p class="hint">Hit <b>Discover</b> to find Rokus on your network. If one isn't cached, you'll be asked for its dev password once.</p>
  {/if}

  <LeaseBoard {board} error={boardError} />
</div>

<style>
  .page { padding: 28px 32px; max-width: 780px; }
  .phead { display: flex; align-items: center; justify-content: space-between; }
  h1 { font-family: var(--font-display); font-size: 22px; font-weight: 700; margin: 0; letter-spacing: -.01em; }
  .ghost { background: var(--color-panel2); color: var(--color-text); border: 1px solid var(--color-line2); border-radius: 8px; padding: 7px 16px; cursor: pointer; font-size: 12px; }
  .ghost:hover:not(:disabled) { border-color: var(--color-violet); }
  .ghost:disabled { opacity: .55; cursor: default; }

  .current { display: flex; align-items: center; gap: 14px; padding: 16px; border: 1px solid var(--color-line); border-radius: 12px; background: var(--color-panel); margin: 16px 0; }
  .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--color-line2); }
  .dot.on { background: var(--color-pass); box-shadow: 0 0 10px var(--color-pass); }
  .model { font-weight: 600; }
  .meta { font-family: var(--font-mono); font-size: 12px; color: var(--color-haze); margin-top: 2px; }
  .meta code { color: #b7c0ff; }
  .badge { margin-left: auto; font-size: 11px; color: var(--color-pass); border: 1px solid rgba(69,212,131,.4); border-radius: 999px; padding: 2px 10px; }
  .msg { color: var(--color-fail); font-family: var(--font-mono); font-size: 12px; }

  .eyebrow { font-size: 11px; letter-spacing: .1em; text-transform: uppercase; color: var(--color-haze); margin: 6px 0 8px; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  li { display: flex; align-items: center; gap: 12px; padding: 12px 14px; border: 1px solid var(--color-line); border-radius: 10px; background: var(--color-panel); }
  .ddot { width: 8px; height: 8px; border-radius: 50%; background: var(--color-line2); flex: none; }
  .ddot.on { background: var(--color-pass); }
  .dinfo { display: flex; flex-direction: column; flex: 1; }
  .dname { font-weight: 600; }
  .dmeta { font-family: var(--font-mono); font-size: 12px; color: var(--color-haze); }
  .cached { font-size: 11px; color: var(--color-haze); }
  .connect { background: var(--color-violet); color: #0c0e14; font-weight: 700; border: none; border-radius: 8px; padding: 7px 16px; cursor: pointer; font-size: 12px; }
  .connect:hover:not(:disabled) { background: #8f80ff; }
  .connect:disabled { opacity: .6; cursor: default; }
  .hint { color: var(--color-haze); }
  .link { background: none; border: none; color: var(--color-violet); cursor: pointer; padding: 0; font: inherit; text-decoration: underline; }
</style>
