// Copyright (c) 2026 Roku, Inc.
// SPDX-License-Identifier: MIT

/**
 * Conformance adapter contract.
 *
 * The behavioural conformance suite (`runTmConformance`) is adapter-agnostic: it
 * asserts contract invariants that EVERY `TreeManipulationApi` implementation
 * must satisfy, whichever renderer backs it. `TreeManipulationApi` is a
 * write-only surface
 * (it has no getters), so the suite cannot read tree state back directly. Every
 * observation therefore flows through one of two channels the contract already
 * defines:
 *
 *   - node field-change callbacks (`NodeFieldChangeEvent`), driven by
 *     `registerFieldChangeHandler` + a `setNodeProp*` call, and
 *   - anchor field-change callbacks (`AnchorManipulationEventApi`).
 *
 * A `ConformanceAdapter` is the minimum an implementation must expose for the
 * suite to run against it: the frozen APIs plus a small, explicitly non-frozen
 * test harness (`probe`) that lets the suite subscribe to the field-change
 * callbacks the adapter emits. `probe` is NOT part of the frozen TM contract —
 * it exists only so every production adapter can be driven by one test file.
 */

import type {
    AnchorManipulationApi,
    InternStringApi,
    StructuredDataApi,
    TmNodeRef,
    TmStringRef,
    TreeManipulationApi
} from "../tm-v1";

/**
 * A single node field-change notification, normalized across the seven typed
 * `onNode*FieldChange` callbacks into one shape the suite can assert on.
 */
export interface FieldChangeRecord {
    nodeRef: TmNodeRef;
    field: string;
    /** `undefined` for the null-field-change callback. */
    value?: boolean | number | string | object | null;
    kind: "null" | "bool" | "int" | "float" | "string" | "object" | "array";
}

/**
 * Non-frozen test harness an adapter provides so the conformance suite can
 * observe the field-change callbacks it emits. Deliberately minimal.
 */
export interface ConformanceProbe {
    /**
     * Subscribe to node field-change notifications the adapter routes through its
     * `NodeFieldChangeEvent` implementation. Returns an unsubscribe function.
     */
    onFieldChange(listener: (record: FieldChangeRecord) => void): () => void;

    /**
     * Resolve an interned string ref back to a plain string, so assertions can
     * be written against field names rather than opaque refs. Adapters that key
     * fields by interned refs implement this via their interner.
     */
    resolveString(ref: TmStringRef): string;

    /** Reset all adapter state between test cases (nodes, handlers, anchors). */
    reset(): void;
}

/**
 * The bundle of frozen APIs (plus the non-frozen `probe`) that the conformance
 * suite drives. An implementation wires its real APIs here; the suite never
 * imports an adapter directly.
 */
export interface ConformanceAdapter {
    tm: TreeManipulationApi;
    anchor: AnchorManipulationApi;
    structuredData: StructuredDataApi;
    intern: InternStringApi;
    probe: ConformanceProbe;

    /**
     * Create (or return) the virtual anchor node ref every TM op is rooted at.
     * An implementation may use a real anchor or an opaque sentinel root.
     */
    createAnchor(): TmNodeRef;
}

/** Factory the suite calls once per test to get a fresh adapter instance. */
export type ConformanceAdapterFactory = () => ConformanceAdapter;
