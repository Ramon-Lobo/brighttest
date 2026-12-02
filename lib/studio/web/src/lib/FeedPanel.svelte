<script>
  // Screen source: device screenshots (default) or a browser capture-card feed (getUserMedia) with per-feed calibration.
  // `feed` is { stream, deviceId, label, rect, auto, ready, w, h } while a feed is live, else null. App turns screenshots off for it.
  import { onMount, onDestroy } from 'svelte';
  import { studio } from './store.svelte.js';
  import { autoRect, applyNudge, loadCal, saveCal, loadLastFeed, saveLastFeed, friendlyError, CARD_HELD_HINT, serverFeedId, isServerFeedId, serverFeedLabel, friendlyFeedCode, feedChip } from './feed.js';

  let { feed = $bindable(null), calibrating = $bindable(false) } = $props();
  let devices = $state([]);
  let msg = $state('');
  let busy = $state(false);
  let timer = null;
  const store = typeof localStorage === 'undefined' ? null : localStorage;
  const supported = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
  const needsGrant = $derived(devices.length > 0 && devices.some((d) => !d.label));

  // Server capture: devices the Studio machine's bridge can open (labels only). Session-only; never written to config.
  let serverDevices = $state([]);
  let serverEnabled = $state(true);
  let chip = $state({ key: 'off', text: 'off' });
  let pollTimer = null;
  const serverJson = async (path, init) => {
    const r = await fetch(path, init);
    let j = null;
    try { j = await r.json(); } catch {}
    return { ok: r.ok, status: r.status, json: j };
  };
  async function loadServer() {
    try {
      const st = await serverJson('/api/feed/status');
      if (st.ok && st.json) { serverEnabled = st.json.enabled !== false; if (!serverEnabled) msg = msg || friendlyFeedCode('FEED_NO_FFMPEG'); }
      if (!serverEnabled) { serverDevices = []; return; }
      const d = await serverJson('/api/feed/devices');
      serverDevices = d.ok && Array.isArray(d.json?.devices) ? d.json.devices.map((x) => x.label).filter(Boolean) : [];
    } catch { serverDevices = []; }
  }
  function applyStatus(st) {
    if (!feed || feed.kind !== 'server' || !st || feed.streamError) return; // a stream refusal stays until Retry
    chip = feedChip(st);
    const text = chip.key === 'failed' || chip.key === 'no-signal' || chip.key === 'off' ? friendlyFeedCode(st.code) : '';
    if (st.state === 'stalled') msg = friendlyFeedCode('FEED_STALLED');
    else if (chip.key === 'live' || chip.key === 'starting') { if (msg && feed.state !== chip.key) msg = ''; }
    else if (text) msg = text;
    if (feed.state !== chip.key || feed.ready !== (chip.key === 'live')) feed = { ...feed, state: chip.key, ready: chip.key === 'live' };
  }
  async function poll() {
    try { const r = await serverJson('/api/feed/status'); if (r.ok) applyStatus(r.json); } catch {}
  }
  function startPoll() { clearInterval(pollTimer); pollTimer = setInterval(poll, 1000); }
  async function pickServer(label) {
    busy = true; msg = '';
    try {
      if (feed) stop('');
      const r = await serverJson('/api/feed/select', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device: label }) });
      if (!r.ok) { msg = friendlyFeedCode(r.json?.code) || 'Could not select that capture device.'; return; }
      const id = serverFeedId(label);
      const saved = store ? loadCal(store, id) : null;
      feed = { kind: 'server', deviceId: id, label, w: 0, h: 0, rect: saved ? saved.C : { x: 0, y: 0, w: 1, h: 1 }, auto: saved ? saved.auto : true, ready: false, state: 'starting' };
      chip = { key: 'starting', text: 'starting' };
      startPoll();
    } catch { msg = friendlyFeedCode('FEED_EXITED'); }
    finally { busy = false; }
  }
  // The <img> could not load the stream (for example 429 when too many tabs watch): ask the route why.
  async function streamFailed() {
    if (!feed || feed.kind !== 'server') return;
    const ac = new AbortController();
    try {
      const r = await fetch('/api/feed.mjpg', { signal: ac.signal });
      if (!r.ok) { const j = await r.json().catch(() => null); const code = j?.code || 'FEED_EXITED'; msg = friendlyFeedCode(code); feed = { ...feed, state: 'failed', ready: false, streamError: code }; chip = { key: 'failed', text: 'failed' }; }
    } catch {} finally { ac.abort(); }
  }
  export { streamFailed };
  async function retryServer() {
    if (!feed || feed.kind !== 'server') return;
    msg = '';
    try { const r = await serverJson('/api/feed/restart', { method: 'POST' }); feed = { ...feed, state: 'starting', ready: false, streamError: null }; chip = { key: 'starting', text: 'starting' }; if (r.ok) setTimeout(poll, 300); } catch {}
  }
  const showRetry = $derived(feed?.kind === 'server' && (chip.key === 'failed' || chip.key === 'no-signal'));

  async function listDevices() {
    try { devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput' && d.deviceId); } catch { devices = []; }
  }
  function stopStream(s) { try { s?.getTracks().forEach((t) => t.stop()); } catch {} }
  function stop(message = '') {
    clearTimeout(timer); timer = null; clearInterval(pollTimer); pollTimer = null;
    if (feed) { stopStream(feed.stream); }
    feed = null; calibrating = false; saveLastFeed(store, null);
    msg = message;
  }
  // Allow camera access: one short grant so the device labels appear, then release it.
  async function allow() {
    msg = '';
    try { const s = await navigator.mediaDevices.getUserMedia({ video: true, audio: false }); stopStream(s); await listDevices(); }
    catch (e) { msg = friendlyError(e?.name); }
  }
  async function pick(deviceId) {
    if (busy) return;
    if (!deviceId) { stop(''); return; }
    if (isServerFeedId(deviceId)) return pickServer(serverFeedLabel(deviceId));
    clearInterval(pollTimer); pollTimer = null;
    busy = true; msg = '';
    const prev = feed; 
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } }, audio: false });
      if (prev) { stopStream(prev.stream); }
      clearTimeout(timer);
      const track = stream.getVideoTracks()[0];
      const st = track?.getSettings?.() || {};
      const label = track?.label || devices.find((d) => d.deviceId === deviceId)?.label || '';
      const saved = store ? loadCal(store, deviceId) : null;
      const f = { stream, deviceId, label, w: st.width || 0, h: st.height || 0, rect: saved ? saved.C : autoRect(st.width, st.height), auto: saved ? saved.auto : true, ready: false };
      feed = f;
      saveLastFeed(store, deviceId);
      track?.addEventListener('ended', () => { if (feed && feed.stream === stream) stop('The feed stopped (capture device unplugged?). Back to device screenshots.'); });
      // The first frames of a card are often its own splash: wait about 2 s before trusting the frame size.
      timer = setTimeout(() => {
        if (!feed || feed.stream !== stream) return;
        const s2 = track?.getSettings?.() || {};
        feed = { ...feed, w: s2.width || feed.w, h: s2.height || feed.h, rect: saved ? feed.rect : autoRect(s2.width || feed.w, s2.height || feed.h), ready: true };
      }, 2000);
      await listDevices();
    } catch (e) {
      msg = friendlyError(e?.name) + ' Using device screenshots.';
      if (!prev) feed = null;
    } finally { busy = false; }
  }
  function persist() { if (feed && store) saveCal(store, feed.deviceId, { label: feed.label, C: feed.rect, auto: feed.auto }); }
  function nudge(n) {
    if (!feed) return;
    feed = { ...feed, rect: applyNudge(feed.rect, studio.scene, n), auto: false };
    persist();
  }
  function resetAuto() {
    if (!feed) return;
    feed = { ...feed, rect: autoRect(feed.w, feed.h), auto: true };
    persist();
  }

  onMount(async () => {
    loadServer();
    if (!supported) return;
    await listDevices();
    // Reopen the last feed only when the camera permission is already granted and the device is still there (no prompt on load).
    const last = loadLastFeed(store);
    if (!last || !devices.some((d) => d.deviceId === last)) return;
    try { const p = await navigator.permissions?.query({ name: 'camera' }); if (p?.state === 'granted') await pick(last); } catch {}
  });
  onDestroy(() => { clearTimeout(timer); clearInterval(pollTimer); });
</script>

{#if supported || serverDevices.length || !serverEnabled}
<div class="feedsrc" data-testid="feed-panel">
  <label class="fl" for="feed-source-select">Screen source</label>
  <select id="feed-source-select" data-testid="feed-source" aria-label="Screen source" value={feed?.deviceId || ''} disabled={busy} onchange={(e) => pick(e.currentTarget.value)}>
    <option value="">Device screenshots</option>
    {#each devices as d, i (d.deviceId)}<option value={d.deviceId}>{d.label || `Camera ${i + 1}`}</option>{/each}
    {#each serverDevices as l (l)}<option value={serverFeedId(l)}>Server: {l}</option>{/each}
  </select>
  {#if supported && (!devices.length || needsGrant)}
    <button type="button" class="mini" data-testid="feed-allow" onclick={allow}>Allow camera access</button>
  {/if}
  {#if feed}
    {#if feed.kind === 'server'}
      <span class="st chip {chip.key}" data-testid="feed-status" role="status">{chip.key === 'live' ? `live ${feed.w || '?'}x${feed.h || '?'}` : chip.text}</span>
      {#if showRetry}<button type="button" class="mini" data-testid="feed-retry" onclick={retryServer}>Retry</button>{/if}
    {:else}
    <span class="st" data-testid="feed-status" role="status">{feed.ready ? `live ${feed.w || '?'}x${feed.h || '?'}` : 'waiting for signal'}</span>
    {#if !msg}<span class="hint" data-testid="feed-card-held">{CARD_HELD_HINT}</span>{/if}
    {/if}
    <button type="button" class="mini" data-testid="feed-calibrate" aria-expanded={calibrating} onclick={() => (calibrating = !calibrating)}>Calibrate</button>
    {#if calibrating}
      <span class="cal" data-testid="feed-calibrate-panel" role="group" aria-label="Feed calibration">
        <button type="button" class="mini" data-testid="feed-nudge-left" aria-label="Move picture left" onclick={() => nudge({ dx: -10 })}>←</button>
        <button type="button" class="mini" data-testid="feed-nudge-right" aria-label="Move picture right" onclick={() => nudge({ dx: 10 })}>→</button>
        <button type="button" class="mini" data-testid="feed-nudge-up" aria-label="Move picture up" onclick={() => nudge({ dy: -10 })}>↑</button>
        <button type="button" class="mini" data-testid="feed-nudge-down" aria-label="Move picture down" onclick={() => nudge({ dy: 10 })}>↓</button>
        <button type="button" class="mini" data-testid="feed-scale-up" aria-label="Zoom picture in" onclick={() => nudge({ sw: -1, sh: -1 })}>+</button>
        <button type="button" class="mini" data-testid="feed-scale-down" aria-label="Zoom picture out" onclick={() => nudge({ sw: 1, sh: 1 })}>−</button>
        <button type="button" class="mini" data-testid="feed-reset-auto" onclick={resetAuto}>Reset to auto</button>
        <span class="st" data-testid="feed-rect">{feed.auto ? 'auto' : 'manual'}: {Math.round(feed.rect.x * 1000) / 10}, {Math.round(feed.rect.y * 1000) / 10}, {Math.round(feed.rect.w * 1000) / 10} x {Math.round(feed.rect.h * 1000) / 10} %</span>
      </span>
    {/if}
  {/if}
  {#if msg}<span class="err" data-testid="feed-message" role="status">{msg}</span>{/if}
</div>
{/if}

<style>
  .feedsrc { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--color-haze); flex-wrap: wrap; }
  .cal { display: inline-flex; align-items: center; gap: 4px; }
  select { background: var(--color-panel2); color: var(--color-text); border: 1px solid var(--color-line2); border-radius: 6px; padding: 3px 6px; font-size: 12px; max-width: 200px; }
  .mini { background: var(--color-panel2); color: var(--color-text); border: 1px solid var(--color-line2); border-radius: 6px; padding: 2px 8px; font-size: 12px; cursor: pointer; }
  .mini:hover { border-color: var(--color-violet); }
  .st { font-family: var(--font-mono); font-size: 11px; }
  .chip.live { color: var(--color-pass); }
  .chip.failed { color: var(--color-fail); }
  .chip.no-signal { color: var(--color-amber); }
  .hint { color: var(--color-haze); font-size: 11px; max-width: 360px; }
  .err { color: var(--color-amber); max-width: 360px; }
</style>
