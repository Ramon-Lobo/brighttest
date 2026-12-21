// Contract: the merged config returned by lib/config.js loadConfig (brighttest.json plus defaults).
// Values read from the user's file are loose until a validator narrows them; optional means "may be absent".

/** `deviceLease`: durations are a number of ms or a string such as '90s', '10m' or '1h'. */
export interface DeviceLeaseConfig {
  pool?: string[]; // device hosts (IPv4 or host name, no port), no duplicates; validated where the pool is used
  enabled?: boolean; // false is the same as --no-lease for this project (warned, audited); default true
  wait?: string | number; // how long a device command queues for the device; default '30m'
  maxHold?: string | number; // hard cap on one hold; default '60m'
  sessionIdle?: string | number; // session lease idle TTL; default '10m'
  sessionMax?: string | number; // session lease hard cap; default '45m'
  hygiene?: string; // 'home' | 'none': Home twice after acquiring; default 'home'
  studioIdle?: string | number; // Studio releases after this long without user activity; default '5m'
  studioYield?: string | number; // Studio releases after this long when someone is queued; default '60s'
  [key: string]: unknown;
}

export interface DeviceInfoConfig {
  model?: string;
  osVersion?: string;
  locale?: string;
  uiResolution?: string; // '480p' | '720p' | '1080p', validated at runtime
  connectionType?: string; // 'WiredConnection' | 'WiFiConnection', validated at runtime
  friendlyName?: string;
  country?: string;
}

export interface BuildsConfig {
  dir: string | null;
  record: boolean;
  maxCount: number;
  maxTotalMB: number;
  maxZipMB: number;
}

/** `instrument.net`: the redact block lives here (instrument.net.redact), never at cfg.net.redact. */
export interface InstrumentNetConfig {
  fixtures?: string | string[];
  unmatched?: string;
  upstreamHosts?: string[];
  redact?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface InstrumentStateConfig {
  redact?: { paths?: string[] };
  publish?: { maxBytes?: number; intervalMs?: number };
  callable?: string[]; // callFunc names the write path may run (BrightScript identifiers, at most 64)
  dispatch?: string[]; // dispatch functions wrapped so their calls are recorded (identifiers, at most 64)
  tasks?: string[]; // Task entry functions (opt-in) wrapped so the Task is snapshotted (identifiers, at most 64)
  registrySections?: string[]; // registry section names to include in the state snapshot
  caps?: { depth?: number; arrayItems?: number; stringBytes?: number };
  [key: string]: unknown;
}

export interface InstrumentConfig {
  strict: boolean;
  enabled?: boolean;
  exclude?: string[];
  strictAccept?: string[];
  state?: boolean | InstrumentStateConfig;
  net?: InstrumentNetConfig;
  [key: string]: unknown;
}

export interface BrighttestConfig {
  rootDir: string;
  sourceGlobs: string[];
  testsFilePattern: string;
  stagingDir: string;
  deviceLease: DeviceLeaseConfig;
  instrument: InstrumentConfig;
  builds: BuildsConfig;
  deviceIdleTimeout?: number;
  /** Heap (MB) of the headless engine child; integer, at least 256. One cap for every isolate; wins over `engineHeapBudgetMb`. Default: the per-isolate budget on a patched engine, else min(8192, 3/4 of memory), floor 512. */
  engineHeapMb?: number;
  /** Per-isolate heap caps (MB) of the headless engine (app thread, coverage task, Task hosts); each integer, at least 256. Needs a patched engine with per-isolate caps; ignored when `engineHeapMb` is set. Default: derived from the memory available. */
  engineHeapBudgetMb?: { app?: number; coverage?: number; task?: number };
  /** Coverage hit counts: "first" (engine default, once per component instance) or "exact" (per execution; costs memory and time). Needs rooibos-roku 5.17.0-bt.4+. */
  coverageHitCounts?: 'first' | 'exact';
  /** Headless lanes: run the spec files in this many engine processes at once (1 to 64, or "auto" by CPUs and memory) and merge the results. Unset or 1 runs one process; `--shards` wins. */
  shards?: string | number;
  /** With `shards`: lists of spec file globs (relative to rootDir) that must run in one shard; everything that runs between the first and last match stays with them. */
  shardGroups?: string[][];
  /** Timers, Animations and Tasks a suite leaves running: "warn" (default) reports them, "stop" also stops them after the suite, "off" does nothing. Headless scene lanes with the patched engines only. */
  leftovers?: 'off' | 'warn' | 'stop';
  deviceInfo?: DeviceInfoConfig;
  /** End-to-end settings. `screens`: the screen map library, a directory or `.screen.json` file or a list of them, relative to the project root. No default. */
  e2e?: { screens?: string | string[]; [key: string]: unknown };
  /** TypeScript (Jest) lane, `brighttest ts`: the project's own Jest is spawned as a child process. See docs/guide/rsg-2-0.md. */
  ts?: { projectDir?: string; node?: string; command?: string[]; jestConfig?: string; args?: string[]; timeoutSec?: number; device?: { jestConfig?: string } };
  studio?: { feed?: { device?: string; fps: number; width: number; quality: number }; feedWarning?: string; [key: string]: unknown };
  instrumentExclude?: string[];
  [key: string]: unknown;
}

export interface HeadlessInstrument {
  enabled: boolean;
  state: false | InstrumentStateConfig;
  net: unknown;
  warning?: string;
}
