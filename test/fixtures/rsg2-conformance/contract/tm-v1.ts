// Copyright (c) 2026 Roku, Inc.
// SPDX-License-Identifier: MIT

/**
 * TM API v1 — the frozen Tree Manipulation contract.
 *
 * This module is the *only* surface a separate renderer implementation is
 * permitted to depend on. It re-exports the Layer A bridge interfaces that make
 * up the frozen TreeManipulationApi contract, and nothing else. Importing from
 * the main `@roku-sdk/interfaces` barrel instead of this path pulls in unfrozen,
 * internal types that carry no compatibility guarantee.
 *
 * ## Freeze policy (see FREEZE.md)
 *
 * - **Additive-only within a major version.** New optional members and new
 *   interfaces are a MINOR bump and stay inside v1.
 * - **Any signature change to an existing member is a MAJOR bump** (v2), and the
 *   previous major is kept exported alongside it for a deprecation window so
 *   independent renderer implementations do not have to move in lockstep.
 * - **Removing a member is a MAJOR bump**, deprecate first.
 *
 * The policy is mechanically enforced by the committed declaration snapshot
 * `contract/__snapshots__/tm-v1.contract.d.ts` and the `contract:check` script,
 * which fails CI on any drift so the version decision is forced at review time.
 *
 * ## Not frozen in v1
 *
 * The tween / field-interpolator field contract is deliberately excluded: FR3/FR4
 * mark it "in development." FR1's freeze applies to it as soon as it is real; it
 * will be added here (a MINOR bump) when firmware lands its contract, not before,
 * so we do not freeze a surface that is about to move.
 */

// --- Tree manipulation core + field-change events ---
export type {
    TreeManipulationApi,
    NodeFieldChangeEvent,
    TmObjectRef,
    TmArrayRef,
    TmNodeRef,
    TmStringRef,
    TmFunction,
    TmValue
} from "../tm-interface";

// --- Anchor manipulation (in + out) ---
export type {
    AnchorManipulationApi,
    AnchorManipulationEventApi,
    AnNodeRef,
    AnArrayRef,
    AnObjectRef
} from "../an-interface";

// --- Structured data ---
export type { StructuredDataApi } from "../sd-interface";

// --- String interning ---
export type { InternStringApi, InternedStringRef } from "../intern-interface";

// --- Component declaration ---
export type { ComponentDeclaration } from "../cd-interface";

// --- Transactions ---
export type { TransactionApi } from "../transaction";

// --- Setup / API wiring ---
export type { SetupApi } from "../setup";

// --- Font measurement ---
// The frozen surface is the narrow `FontMeasure` (the portable metric subset a renderer
// consumes), NOT the full `FontMeasureApi`. The additional metrics (max-advance, underline
// position/thickness) stay in `FontMeasureApi` for SceneGraph apps but are kept out of the
// frozen contract so it pins only metrics every renderer can produce exactly.
export type { FontMeasure } from "../font";

// --- Process (uncaught exception / rejection hooks) ---
export type { ProcessApi, DoneCallback } from "../process";

// --- Remote key ---
export { RemoteKey } from "../remote-key";
export type { KnownRemoteKeyName, RemoteKeyName, RemoteKeyNameCompat, RemoteKeyEvent } from "../remote-key";

/**
 * Semantic version of the frozen TM API contract exposed by this module.
 *
 * Bump the MINOR when adding optional members / new interfaces to this barrel.
 * Bump the MAJOR (and create a sibling `tm-v2.ts`) for any breaking change; keep
 * this module exported through its deprecation window.
 */
export const TM_CONTRACT_VERSION = "1.3.0" as const;
