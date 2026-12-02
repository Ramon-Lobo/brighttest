<script setup lang="ts">
import { computed, ref } from 'vue'
import { withBase } from 'vitepress'

// Home page for both docs tiers. The short tier is served at "/" and the full tier at "/full/", so internal links
// get the /full prefix when `full` is set. The default slot holds the page's own markdown (where to start, related
// links), placed between the feature grid and the closing call to action.
const props = defineProps<{ full?: boolean }>()
const to = (p: string) => withBase((props.full ? '/full' : '') + p)

const INSTALL = 'npm i -D brighttest'
const copied = ref<'' | 'ok' | 'fail'>('')
let timer: ReturnType<typeof setTimeout> | undefined
async function copy() {
  let ok = false
  try {
    await navigator.clipboard.writeText(INSTALL)
    ok = true
  } catch {
    // Fallback for non-secure contexts and older browsers.
    try {
      const ta = document.createElement('textarea')
      ta.value = INSTALL
      ta.setAttribute('readonly', '')
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      ok = document.execCommand('copy')
      document.body.removeChild(ta)
    } catch {
      ok = false
    }
  }
  copied.value = ok ? 'ok' : 'fail'
  clearTimeout(timer)
  timer = setTimeout(() => (copied.value = ''), 2200)
}
const copyLabel = computed(() => (copied.value === 'ok' ? 'Copied' : copied.value === 'fail' ? 'Press Ctrl+C' : 'Copy'))

const lanes = [
  {
    key: 'headless',
    name: 'Headless',
    tag: 'No device',
    text: 'Runs on a BrightScript simulator in Node. Fast CI feedback.',
    points: ['Sub-second local runs', 'Coverage and LCOV', 'SceneGraph node suites'],
  },
  {
    key: 'device',
    name: 'Device',
    tag: 'Real Roku',
    text: 'The same specs, deployed to hardware to confirm fidelity.',
    points: ['Same .spec.bs files', 'Coverage on device', 'Cross-check diff of both lanes'],
  },
  {
    key: 'e2e',
    name: 'E2E',
    tag: 'Over ECP',
    text: 'YAML flows that drive a real Roku like a user.',
    points: ['Launch, D-pad, type, assert', 'Focus path-finding', 'Screenshots and video'],
  },
]

const studio = [
  ['Live view', 'The live SceneGraph of a running device, with its remote.'],
  ['Flow recorder', 'Author flows and read a step trace of every run.'],
  ['App state', 'Inspect and edit the state of an instrumented build.'],
  ['Profiling', 'Measure a running app from the same window.'],
]

// Simple 24px stroke icons (inline, no icon font, no requests).
const features = [
  { t: 'CI without devices', h: '/guide/getting-started', d: 'The default lane runs specs headlessly on a simulator in Node. No Roku hardware needed.', i: 'M4 5h16v11H4zM8 20h8M12 16v4' },
  { t: 'Mocking and coverage', h: '/writing-tests/', d: 'Full Rooibos assertions and mocks, plus real coverage and LCOV, headless.', i: 'M12 3a9 9 0 1 0 9 9h-9zM15 3.5A9 9 0 0 1 20.5 9H15z' },
  { t: 'Fast feedback', h: '/writing-tests/headless-vs-device', d: 'Sub-second local runs. No more package, sideload, ECP or telnet cycle.', i: 'M13 2 4 14h7l-1 8 9-12h-7z' },
  { t: 'One spec, every lane', h: '/writing-tests/headless-vs-device', d: 'The exact same .spec.bs runs headless and on device, @SGNode suites included.', i: 'M4 6h16M4 12h16M4 18h16M8 3v6M16 9v6M10 15v6' },
  { t: 'On-device E2E', h: '/e2e/', d: 'Deterministic UI tests on a real Roku, driven by readable YAML flows.', i: 'M5 3h14v18H5zM9 8h6M9 12h6M9 16h3' },
  { t: 'Studio', h: '/guide/studio', d: 'A local web app on a device: live SceneGraph, remote, flows, app state and profiling.', i: 'M3 5h18v14H3zM3 9h18M7 7h.01M10 7h.01' },
  { t: 'Instrumented builds', h: '/guide/instrument', d: 'A debug-only package built without editing your source, with a release gate.', i: 'M12 3 4 6v6c0 4.5 3.2 7.6 8 9 4.8-1.4 8-4.5 8-9V6zM9 12l2 2 4-4' },
  { t: 'Shared devices', h: '/guide/device-lease', d: 'A per-device lease so terminals, worktrees, agents and CI jobs queue instead of colliding.', i: 'M7 11V8a5 5 0 0 1 10 0v3M5 11h14v10H5z' },
  { t: 'Built for AI agents', h: '/guide/agent-skills', d: 'An assessment command, agent skills with safety rules, and an MCP server.', i: 'M9 3v3M15 3v3M5 8h14v10H5zM9 13h.01M15 13h.01M9 21v-3M15 21v-3' },
]
</script>

<template>
  <div class="landing">
    <!-- 1. Hero -->
    <section class="hero" aria-labelledby="landing-title">
      <div class="hero-text">
        <h1 id="landing-title" class="hero-name">brighttest</h1>
        <p class="hero-tagline">Write a test once. Run it headless or on a real Roku.</p>
        <p class="hero-sub">
          Unified BrightScript testing in Rooibos syntax: fast CI with coverage and no device, then the same specs on hardware to confirm fidelity.
        </p>
        <div class="hero-actions">
          <a class="btn btn-brand" :href="to('/guide/getting-started')">Quick start</a>
          <a class="btn btn-alt" href="https://github.com/Ramon-Lobo/brighttest">GitHub</a>
        </div>
        <div class="install">
          <code class="install-cmd"><span class="prompt" aria-hidden="true">$</span> {{ INSTALL }}</code>
          <button type="button" class="install-copy" :aria-label="'Copy install command: ' + INSTALL" @click="copy">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="9" y="9" width="11" height="11" rx="2" />
              <path d="M5 15V6a2 2 0 0 1 2-2h9" />
            </svg>
            <span>{{ copyLabel }}</span>
          </button>
          <span class="sr-only" role="status" aria-live="polite">{{ copied === 'ok' ? 'Copied to clipboard' : '' }}</span>
        </div>
      </div>
      <div class="hero-mark">
        <svg viewBox="0 0 256 256" role="img" aria-label="brighttest wolf logo" class="wolf">
          <rect width="256" height="256" rx="56" fill="#5A4FD6" />
          <g transform="translate(0 4)">
            <path d="M56 30L104 70L128 64L152 70L200 30L224 120L178 188L146 226L128 234L110 226L78 188L32 120Z" fill="#f6f5ff" />
            <path d="M60 52L94 76L66 100Z" fill="#b7aeff" />
            <path d="M196 52L162 76L190 100Z" fill="#b7aeff" />
            <path d="M128 64L108 120L128 190L148 120Z" fill="#e7e4ff" />
            <path d="M32 120L78 188L100 150L70 116Z" fill="#cfc9ff" />
            <path d="M224 120L178 188L156 150L186 116Z" fill="#cfc9ff" />
            <path d="M62 112L108 128L100 142L70 132Z" fill="#5a4fd6" />
            <path d="M194 112L148 128L156 142L186 132Z" fill="#5a4fd6" />
            <path d="M114 208L142 208L128 226Z" fill="#5a4fd6" />
          </g>
        </svg>
      </div>
    </section>

    <!-- 2. Lanes -->
    <section class="section" aria-labelledby="landing-lanes">
      <h2 id="landing-lanes" class="section-title">One spec, three lanes</h2>
      <p class="section-lead">Write it once in Rooibos syntax, then choose where it runs.</p>
      <div class="spec-bar"><code>*.spec.bs</code><span class="spec-stem" aria-hidden="true"></span></div>
      <div class="lanes">
        <article v-for="l in lanes" :key="l.key" class="lane" :class="'lane-' + l.key">
          <header>
            <h3>{{ l.name }}</h3>
            <span class="lane-tag">{{ l.tag }}</span>
          </header>
          <p>{{ l.text }}</p>
          <ul>
            <li v-for="p in l.points" :key="p">{{ p }}</li>
          </ul>
        </article>
      </div>
      <p class="lanes-note">
        <code>--cross-check</code> runs the headless and device lanes together and diffs the results per test, so you can trust the fast lane.
      </p>
    </section>

    <!-- 3. Terminal -->
    <section class="section" aria-labelledby="landing-term">
      <h2 id="landing-term" class="section-title">See it run</h2>
      <p class="section-lead">One command, no device. Then the cross-check against hardware.</p>
      <div class="window">
        <div class="window-bar" aria-hidden="true"><i></i><i></i><i></i></div>
        <pre class="term" tabindex="0" role="region" aria-label="Example terminal output"><code><span class="c-dim">$</span> npx brighttest
brighttest: headless lane

  <span class="c-ok">✓</span> addNumbers &gt; adds two positive numbers

====================================================
  brighttest (headless): 1 passed, 0 failed
====================================================

<span class="c-dim">$</span> npx brighttest --cross-check --host &lt;roku-ip&gt; --password &lt;dev-pw&gt;
agree            : 76   (same result in both lanes)
device-only      : 0    (ran on device but not headless)
DIVERGENT        : 0    (headless ≠ device — fidelity risk)
<span class="c-ok">✓ No divergence. Headless results match the device for all 76 shared tests.</span></code></pre>
      </div>
    </section>

    <!-- 4. Studio -->
    <section class="section studio" aria-labelledby="landing-studio">
      <div class="studio-text">
        <h2 id="landing-studio" class="section-title">Studio</h2>
        <p class="section-lead">A local web app on a device, for when you want to see what the test sees.</p>
        <ul class="studio-list">
          <li v-for="s in studio" :key="s[0]"><strong>{{ s[0] }}</strong><span>{{ s[1] }}</span></li>
        </ul>
        <a class="textlink" :href="to('/guide/studio')">Read the Studio guide</a>
      </div>
      <div class="window studio-shot">
        <div class="window-bar" aria-hidden="true"><i></i><i></i><i></i></div>
        <img
          :src="withBase('/images/studio/overview.png')"
          width="1280"
          height="1180"
          loading="lazy"
          alt="Studio overview: a live screenshot of the device with its SceneGraph node overlay, the remote, and the flow editor."
        />
      </div>
    </section>

    <!-- 5. Features -->
    <section class="section" aria-labelledby="landing-features">
      <h2 id="landing-features" class="section-title">Everything around the test</h2>
      <p class="section-lead">The parts that make testing a Roku channel practical, in CI and on your desk.</p>
      <div class="features">
        <article v-for="f in features" :key="f.t" class="feature">
          <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="f.i" /></svg>
          <h3><a :href="to(f.h)">{{ f.t }}</a></h3>
          <p>{{ f.d }}</p>
        </article>
      </div>
    </section>

    <!-- The page's own markdown: where to start, related links -->
    <div class="vp-doc landing-doc"><slot /></div>

    <!-- 6. Call to action and footer -->
    <section class="cta" aria-labelledby="landing-cta">
      <h2 id="landing-cta">Run your first test in a minute</h2>
      <p>Install it, run <code>npx brighttest</code>, and see a result with no device.</p>
      <div class="hero-actions">
        <a class="btn btn-brand" :href="to('/guide/getting-started')">Quick start</a>
        <a class="btn btn-alt" :href="to('/writing-tests/')">Writing tests guide</a>
      </div>
    </section>
    <p class="legal">
      brighttest is an independent, community tool for testing BrightScript apps. It is not affiliated with, endorsed by, or sponsored by
      Roku, Inc. "Roku" and "BrightScript" are trademarks of their respective owners and are used here only to describe what this tool works
      with.
    </p>
  </div>
</template>

<style scoped>
.landing {
  --l-focus: #5a4fd6;
  --l-card: #fff;
  --l-border: #e1defa;
  --l-soft: #f6f5ff;
  --l-accent: #5a4fd6;
  --l-muted: #4a5568;
  --l-chip-bg: #e7e4ff;
  --l-lane-1: #b7c0ff;
  --l-lane-2: #7c6cff;
  --l-lane-3: #5a4fd6;
  --l-chip-fg: #4a3fc4;
  max-width: 1152px;
  margin: 0 auto;
  padding: 24px 24px 0;
  color: var(--vp-c-text-1);
}
.landing a:focus-visible,
.landing button:focus-visible,
.landing .term:focus-visible {
  outline: 3px solid var(--l-focus);
  outline-offset: 3px;
  border-radius: 8px;
}
.landing .hero a:focus-visible,
.landing .hero button:focus-visible,
.landing .cta a:focus-visible {
  outline-color: #b7c0ff;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}

/* Hero: a dark Studio-ink card in both themes, so the white wolf always has its background. */
.hero {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1.25fr) minmax(0, 0.75fr);
  gap: 32px;
  align-items: center;
  padding: 56px 56px;
  border-radius: 28px;
  color: #e7eaf3;
  background:
    radial-gradient(520px 320px at 88% 20%, rgba(124, 108, 255, 0.32), transparent 70%),
    radial-gradient(640px 420px at 10% 110%, rgba(90, 79, 214, 0.35), transparent 70%),
    linear-gradient(135deg, #0c0e14 0%, #1b2030 100%);
  overflow: hidden;
}
.hero-name {
  margin: 0;
  font-size: 56px;
  line-height: 1.05;
  font-weight: 800;
  letter-spacing: -0.02em;
  color: #fff;
}
.hero-tagline {
  margin: 16px 0 0;
  font-size: 26px;
  line-height: 1.25;
  font-weight: 600;
  color: #b7c0ff;
}
.hero-sub {
  margin: 16px 0 0;
  max-width: 520px;
  font-size: 17px;
  line-height: 1.6;
  color: #e7eaf3;
}
.hero-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 28px;
}
.btn {
  display: inline-block;
  padding: 11px 26px;
  border-radius: 999px;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.4;
  text-decoration: none;
  border: 2px solid transparent;
  transition: background-color 0.2s, border-color 0.2s, color 0.2s;
}
.btn-brand {
  background: #7c6cff;
  color: #0c0e14;
}
.btn-brand:hover {
  background: #b7c0ff;
}
.btn-alt {
  border-color: #8a90a6;
  color: #e7eaf3;
}
.btn-alt:hover {
  border-color: #fff;
  background: rgba(255, 255, 255, 0.08);
}
.install {
  display: flex;
  align-items: center;
  gap: 4px;
  width: fit-content;
  max-width: 100%;
  margin-top: 24px;
  padding: 6px 6px 6px 16px;
  border: 1px solid rgba(183, 192, 255, 0.35);
  border-radius: 12px;
  background: rgba(12, 14, 20, 0.6);
}
.install-cmd {
  font-family: var(--vp-font-family-mono);
  font-size: 15px;
  color: #e7eaf3;
  background: none;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.prompt {
  color: #8a90a6;
  margin-right: 6px;
}
.install-copy {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  min-width: 92px;
  justify-content: center;
  margin-left: 12px;
  padding: 7px 12px;
  border: 0;
  border-radius: 8px;
  font-size: 14px;
  font-weight: 600;
  color: #e7eaf3;
  background: rgba(183, 192, 255, 0.16);
  cursor: pointer;
}
.install-copy:hover {
  background: rgba(183, 192, 255, 0.28);
}
.hero-mark {
  display: flex;
  justify-content: center;
}
.wolf {
  width: 100%;
  max-width: 300px;
  height: auto;
  filter: drop-shadow(0 18px 40px rgba(0, 0, 0, 0.45));
}

/* Sections */
.section {
  margin-top: 88px;
}
.section-title {
  margin: 0;
  padding: 0;
  border: 0;
  font-size: 32px;
  line-height: 1.2;
  font-weight: 700;
  letter-spacing: -0.01em;
}
.section-lead {
  margin: 10px 0 0;
  font-size: 17px;
  line-height: 1.6;
  color: var(--l-muted);
}

/* Lanes */
.spec-bar {
  display: flex;
  flex-direction: column;
  align-items: center;
  margin-top: 32px;
}
.spec-bar code {
  padding: 6px 16px;
  border-radius: 999px;
  font-size: 14px;
  font-weight: 600;
  color: var(--l-chip-fg);
  background: var(--l-chip-bg);
}
.spec-stem {
  width: 2px;
  height: 22px;
  background: var(--l-border);
}
.lanes {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 20px;
}
.lane {
  padding: 24px;
  border: 1px solid var(--l-border);
  border-top: 4px solid var(--l-lane-1);
  border-radius: 14px;
  background: var(--l-card);
}
.lane-device {
  border-top-color: var(--l-lane-2);
}
.lane-e2e {
  border-top-color: var(--l-lane-3);
}
.lane header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.lane h3 {
  margin: 0;
  font-size: 22px;
  font-weight: 700;
}
.lane-tag {
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  color: var(--l-chip-fg);
  background: var(--l-chip-bg);
}
.lane p {
  margin: 12px 0;
  color: var(--l-muted);
  line-height: 1.55;
}
.lane ul {
  margin: 0;
  padding: 0;
  list-style: none;
}
.lane li {
  position: relative;
  padding: 5px 0 5px 22px;
  font-size: 15px;
}
.lane li::before {
  content: '';
  position: absolute;
  left: 2px;
  top: 12px;
  width: 8px;
  height: 8px;
  border-radius: 2px;
  background: #7c6cff;
  transform: rotate(45deg);
}
.lanes-note {
  margin: 20px 0 0;
  text-align: center;
  color: var(--l-muted);
  font-size: 15px;
}
.lanes-note code,
.cta code {
  font-size: 0.9em;
}

/* Windows (terminal and screenshot) */
.window {
  margin-top: 28px;
  border: 1px solid var(--l-border);
  border-radius: 14px;
  overflow: hidden;
  background: #0c0e14;
  box-shadow: 0 18px 50px rgba(12, 14, 20, 0.22);
}
.window-bar {
  display: flex;
  gap: 7px;
  padding: 11px 14px;
  background: #1b2030;
}
.window-bar i {
  width: 11px;
  height: 11px;
  border-radius: 50%;
  background: #2f3648;
}
.window-bar i:first-child {
  background: #7c6cff;
}
.term {
  margin: 0;
  padding: 20px 24px;
  overflow-x: auto;
  font-family: var(--vp-font-family-mono);
  font-size: 14px;
  line-height: 1.65;
  color: #e7eaf3;
  background: #0c0e14;
}
.term code {
  background: none;
  color: inherit;
  font-size: inherit;
  white-space: pre;
}
.c-dim {
  color: #8a90a6;
}
.c-ok {
  color: #45d483;
}

/* Studio */
.studio {
  display: grid;
  grid-template-columns: minmax(0, 0.85fr) minmax(0, 1.15fr);
  gap: 48px;
  align-items: center;
}
.studio-list {
  margin: 24px 0 0;
  padding: 0;
  list-style: none;
}
.studio-list li {
  display: flex;
  flex-direction: column;
  padding: 12px 0 12px 16px;
  border-left: 3px solid #7c6cff;
  margin-bottom: 10px;
}
.studio-list strong {
  font-size: 17px;
}
.studio-list span {
  color: var(--l-muted);
  line-height: 1.5;
}
.textlink {
  display: inline-block;
  margin-top: 12px;
  font-weight: 600;
  color: var(--l-accent);
  text-decoration: underline;
  text-underline-offset: 3px;
}
.studio-shot {
  margin-top: 0;
}
.studio-shot img {
  display: block;
  width: 100%;
  height: auto;
}

/* Feature grid */
.features {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
  margin-top: 32px;
}
.feature {
  padding: 22px;
  border: 1px solid var(--l-border);
  border-radius: 14px;
  background: var(--l-card);
}
.feature svg {
  padding: 8px;
  box-sizing: content-box;
  border-radius: 10px;
  color: var(--l-accent);
  background: var(--l-chip-bg);
}
.feature h3 {
  margin: 14px 0 6px;
  font-size: 17px;
  font-weight: 700;
}
.feature h3 a {
  color: inherit;
  text-decoration: none;
}
.feature h3 a::after {
  content: ' →';
  color: var(--l-accent);
}
.feature h3 a:hover {
  text-decoration: underline;
  text-underline-offset: 3px;
}
.feature p {
  margin: 0;
  font-size: 15px;
  line-height: 1.55;
  color: var(--l-muted);
}

/* Page markdown */
.landing-doc {
  margin-top: 72px;
  min-width: 0;
}
/* The doc theme pulls code blocks 24px past the column on phones; here the column is already the page edge. */
.landing-doc :deep(div[class*='language-']),
.landing-doc :deep(.vp-code-group .tabs) {
  margin-left: 0 !important;
  margin-right: 0 !important;
  border-radius: 8px;
}
.landing-doc :deep(.vp-code-group) {
  margin-left: 0 !important;
  margin-right: 0 !important;
}

/* Closing call to action */
.cta {
  margin-top: 72px;
  padding: 48px 24px;
  border-radius: 28px;
  text-align: center;
  color: #e7eaf3;
  background:
    radial-gradient(480px 240px at 50% 120%, rgba(124, 108, 255, 0.32), transparent 70%),
    linear-gradient(135deg, #0c0e14 0%, #1b2030 100%);
}
.cta h2 {
  margin: 0;
  padding: 0;
  border: 0;
  font-size: 30px;
  font-weight: 700;
  color: #fff;
}
.cta p {
  margin: 10px 0 0;
  color: #e7eaf3;
}
.cta code {
  color: #b7c0ff;
  background: rgba(255, 255, 255, 0.1);
  padding: 2px 6px;
  border-radius: 6px;
}
.cta .hero-actions {
  justify-content: center;
}
.legal {
  margin: 32px auto 0;
  max-width: 760px;
  text-align: center;
  font-size: 13px;
  line-height: 1.6;
  color: var(--l-muted);
}

@media (prefers-reduced-motion: no-preference) {
  .hero-text,
  .hero-mark {
    animation: rise 0.7s ease-out both;
  }
  .hero-mark {
    animation-delay: 0.12s;
  }
  @keyframes rise {
    from {
      opacity: 0;
      transform: translateY(14px);
    }
  }
}

@media (max-width: 959px) {
  .hero {
    grid-template-columns: minmax(0, 1fr);
    padding: 40px 32px;
  }
  .hero-mark {
    order: -1;
    justify-content: flex-start;
  }
  .wolf {
    max-width: 150px;
  }
  .lanes,
  .features {
    grid-template-columns: minmax(0, 1fr);
  }
  .features {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .studio {
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
  }
  .studio-shot {
    margin-top: 28px;
  }
}
@media (max-width: 639px) {
  .landing {
    padding: 12px 16px 0;
  }
  .hero {
    padding: 28px 20px;
    border-radius: 20px;
  }
  .hero-name {
    font-size: 40px;
  }
  .hero-tagline {
    font-size: 21px;
  }
  .hero-sub {
    font-size: 16px;
  }
  .section {
    margin-top: 64px;
  }
  .section-title {
    font-size: 26px;
  }
  .features {
    grid-template-columns: minmax(0, 1fr);
  }
  .term {
    padding: 16px;
    font-size: 12.5px;
  }
  .install-cmd {
    font-size: 14px;
  }
  .cta h2 {
    font-size: 24px;
  }
}
</style>

<style>
.dark .landing {
  --l-card: #1b2030;
  --l-border: #2f3648;
  --l-soft: #1b1b1f;
  --l-accent: #b7c0ff;
  --l-muted: #b0b4bf;
  --l-chip-bg: #232838;
  --l-chip-fg: #b7c0ff;
  --l-focus: #b7c0ff;
  --l-lane-1: #5a4fd6;
  --l-lane-2: #7c6cff;
  --l-lane-3: #b7c0ff;
}
</style>
