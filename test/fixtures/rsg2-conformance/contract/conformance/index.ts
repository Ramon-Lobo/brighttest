// Copyright (c) 2026 Roku, Inc.
// SPDX-License-Identifier: MIT

/**
 * TM v1 conformance harness (FR1).
 *
 * Import surface for adapter authors:
 *
 *   import { runTmConformance } from "@roku-sdk/interfaces/tm/v1/conformance";
 *   import type { ConformanceAdapter } from "@roku-sdk/interfaces/tm/v1/conformance";
 *
 * The reference adapter is a test fixture, exported here so adapter authors can
 * see a minimal correct implementation, but it is not a production renderer.
 */

export { runTmConformance } from "./tm-conformance";
export type { ConformanceHarness } from "./tm-conformance";
export type { ConformanceAdapter, ConformanceAdapterFactory, ConformanceProbe, FieldChangeRecord } from "./adapter";
export { makeReferenceAdapter } from "./reference-adapter";
