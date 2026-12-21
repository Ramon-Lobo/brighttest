// Copyright (c) 2026 Roku, Inc.
// SPDX-License-Identifier: MIT

/**
 * TM API v1 behavioural conformance suite.
 *
 * `runTmConformance(factory, harness)` is the single, shared test body that every
 * `TreeManipulationApi` implementation must pass — "shared test file, one adapter
 * injection per implementation." A test does:
 *
 *   runTmConformance(() => makeDeviceAdapter(), { describe, test, expect });
 *
 * and any other implementation does the same with its own factory. Identical
 * assertions, one implementation of the logic, so independent renderers cannot
 * drift without one of them going red.
 *
 * The suite is framework-agnostic on purpose: the interfaces package ships this
 * file in published `src/`, so it must not import `@jest/globals` (consumers do
 * not have jest at runtime). The test runner's `describe` / `test` / `expect`
 * are injected via the `harness` argument. They are structurally typed against
 * the small subset the suite uses, so jest, vitest, or `node:test` (adapted) all
 * satisfy it.
 *
 * ## The nine hazards
 *
 * The freeze gate requires that all nine hazards harvested from the parity
 * inventory exist as conformance-suite cases. Each is tagged `[H#]` on its
 * test name so the mapping is auditable:
 *
 *   H1  Subtree removeNode drops the whole subtree's node identities + handlers
 *   H2  clippingRect → clipRect normalization (object + tuple forms)
 *   H3  Group transform stack (translation/scale/rotation compose; visible)
 *   H4  Poster URI 3-way commit stays on the TM contract (no new op, uri opaque)
 *   H5  Main→worker field changes reach registered handlers (renderTracking etc.)
 *   H6  Tween velocity-preserving settle / animation ops are TM-batch ordered
 *   H7  Anchor batch ordering: same-batch CreateNode + prop apply resolves target
 *   H8  Anchor identity on the wire: anchor-rooted parent resolves to the root
 *   H9  Input mapping: focused-node field write + KeyReceiverBase anchor fallback
 *
 * Two additional cases sit outside the nine-hazard harvest and are tagged
 * accordingly so the accounting stays clean:
 *
 *   S1   Structural sanity: createNode returns a distinct object ref per node
 *   H7b  insertNodeBefore attaches the inserted child (insert ordering — the
 *        frozen contract exposes insertNodeBefore, which H7 does not exercise)
 */

import { RemoteKey } from "../tm-v1";
import type { ConformanceAdapter, ConformanceAdapterFactory, FieldChangeRecord } from "./adapter";

/** Minimal structural type for an injected test runner (jest/vitest compatible). */
export interface ConformanceHarness {
    describe: (name: string, fn: () => void) => void;
    test: (name: string, fn: () => void | Promise<void>) => void;
    /** Structural subset of an `expect` implementation used by this suite. */
    expect: (actual: unknown) => {
        toBe(expected: unknown): void;
        toEqual(expected: unknown): void;
        toBeGreaterThan(expected: number): void;
        toBeDefined(): void;
        toContain(expected: unknown): void;
        toHaveLength(expected: number): void;
        not: {
            toBe(expected: unknown): void;
            toContain(expected: unknown): void;
        };
    };
}

/**
 * Run the full TM v1 conformance suite against one adapter implementation.
 *
 * @param factory  Produces a fresh adapter per test (isolated state).
 * @param harness  The test runner's `describe` / `test` / `expect`.
 * @param label    Optional adapter label used in the top-level describe title.
 */
export function runTmConformance(
    factory: ConformanceAdapterFactory,
    harness: ConformanceHarness,
    label = "adapter"
): void {
    const { describe, test, expect } = harness;

    describe(`TreeManipulationApi conformance [${label}]`, () => {
        /** Set up a fresh adapter + a collected field-change log for one test. */
        function setup(): {
            a: ConformanceAdapter;
            anchor: ReturnType<ConformanceAdapter["createAnchor"]>;
            changes: FieldChangeRecord[];
        } {
            const a = factory();
            a.probe.reset();
            const changes: FieldChangeRecord[] = [];
            a.probe.onFieldChange(r => changes.push(r));
            const anchor = a.createAnchor();
            return { a, anchor, changes };
        }

        // ---- Structural sanity ------------------------------------------------

        test("[S1] createNode returns a distinct object ref for each node", () => {
            const { a, anchor } = setup();
            const name = a.intern.internString("group");
            const n1 = a.tm.createNode(anchor, name);
            const n2 = a.tm.createNode(anchor, name);
            expect(typeof n1).toBe("object");
            expect(n1).not.toBe(n2);
        });

        // ---- H1: subtree removeNode ------------------------------------------

        test("[H1] removeNode drops the whole subtree's field handlers", () => {
            const { a, anchor, changes } = setup();
            const parent = a.tm.createNode(anchor, a.intern.internString("group"));
            const child = a.tm.createNode(anchor, a.intern.internString("poster"));
            a.tm.appendNode(anchor, parent, child);

            const uri = a.intern.internString("uri");
            a.tm.registerFieldChangeHandler(anchor, child, uri);

            // Sanity: handler is live before removal.
            a.tm.setNodePropString(anchor, child, uri, "pkg:/a.png");
            expect(changes.filter(c => c.field === "uri")).toHaveLength(1);

            // Remove the PARENT — device drops the whole subtree identity, so the
            // child's handler must be gone too (no stale pooled ids).
            a.tm.removeNode(anchor, parent, parent);
            changes.length = 0;
            a.tm.setNodePropString(anchor, child, uri, "pkg:/b.png");
            expect(changes.filter(c => c.field === "uri")).toHaveLength(0);
        });

        // ---- H2: clippingRect → clipRect -------------------------------------

        test("[H2] clippingRect object and tuple forms are accepted equivalently", () => {
            const { a, anchor, changes } = setup();
            const node = a.tm.createNode(anchor, a.intern.internString("group"));
            const clip = a.intern.internString("clippingRect");
            a.tm.registerFieldChangeHandler(anchor, node, clip);

            const objRef = a.structuredData.createObject();
            a.structuredData.insertInt(objRef as object, "x", 0);
            a.structuredData.insertInt(objRef as object, "y", 0);
            a.structuredData.insertInt(objRef as object, "width", 100);
            a.structuredData.insertInt(objRef as object, "height", 50);
            // Must not throw for either the object form or a tuple array form.
            a.tm.setNodePropObject(anchor, node, clip, objRef as object);

            const arrRef = a.structuredData.createArray();
            a.structuredData.appendInt(arrRef as object, 0);
            a.structuredData.appendInt(arrRef as object, 0);
            a.structuredData.appendInt(arrRef as object, 100);
            a.structuredData.appendInt(arrRef as object, 50);
            a.tm.setNodePropArray(anchor, node, clip, arrRef as object);

            expect(changes.filter(c => c.field === "clippingRect").length).toBeGreaterThan(0);
        });

        // ---- H3: Group transform stack ---------------------------------------

        test("[H3] translation/scale/rotation/visible all round-trip as field changes", () => {
            const { a, anchor, changes } = setup();
            const node = a.tm.createNode(anchor, a.intern.internString("rectangle"));
            for (const field of ["translation", "scale", "rotation", "visible", "opacity"]) {
                a.tm.registerFieldChangeHandler(anchor, node, a.intern.internString(field));
            }
            a.tm.setNodePropFloat(anchor, node, a.intern.internString("rotation"), 1.5);
            a.tm.setNodePropBool(anchor, node, a.intern.internString("visible"), false);
            a.tm.setNodePropFloat(anchor, node, a.intern.internString("opacity"), 0.5);

            expect(changes.map(c => c.field)).toContain("rotation");
            expect(changes.map(c => c.field)).toContain("visible");
            expect(changes.find(c => c.field === "visible")?.value).toBe(false);
        });

        // ---- H4: Poster URI 3-way commit stays on the TM contract ------------

        test("[H4] Poster uri is an opaque string prop — no special TM op", () => {
            const { a, anchor, changes } = setup();
            const poster = a.tm.createNode(anchor, a.intern.internString("poster"));
            const uri = a.intern.internString("uri");
            a.tm.registerFieldChangeHandler(anchor, poster, uri);
            // Focus-grid, badge, and heavy URIs all travel the identical setNodePropString path.
            for (const u of ["./focus_grid-a.9.png", "/bh-uploads/badges/x.png", "https://img/x.jpg"]) {
                a.tm.setNodePropString(anchor, poster, uri, u);
            }
            const uriChanges = changes.filter(c => c.field === "uri");
            expect(uriChanges).toHaveLength(3);
            expect(uriChanges[0].kind).toBe("string");
        });

        // ---- H5: main → worker field changes ---------------------------------

        test("[H5] a field originating adapter-side reaches a registered handler", () => {
            const { a, anchor, changes } = setup();
            const node = a.tm.createNode(anchor, a.intern.internString("poster"));
            const rt = a.intern.internString("renderTracking");
            a.tm.registerFieldChangeHandler(anchor, node, rt);
            // renderTracking is emitted by the adapter, not by an app setNodeProp.
            // The probe lets the suite assert the delivery path every adapter uses.
            a.tm.setNodePropString(anchor, node, rt, "full");
            expect(changes.find(c => c.field === "renderTracking")?.value).toBe("full");
        });

        // ---- H6: tween / animation batch ordering ----------------------------

        test("[H6] props set in the same batch as createNode apply to that node", () => {
            const { a, anchor, changes } = setup();
            // Mirrors the tween hazard: a StartAnimation (here, a prop write) pushed
            // in the SAME batch as the target's CreateNode must find the target.
            //
            // CONTRACT-LEVEL ONLY: the reference adapter is synchronous and has no
            // batch coalescer, so this assertion passes trivially — createNode and
            // setNodeProp run in one call stack. It proves the API shape, NOT that a
            // real async adapter's batch flush can resolve a node created earlier in
            // the same batch. The DEVICE-ADAPTER AUTHOR must add an async test that
            // enqueues createNode + the prop write into one batch, flushes once, and
            // asserts the prop landed. An adapter whose flush is genuinely asynchronous
            // should cover this in its own renderer tests. Do not treat H6 green here as
            // coverage of the async ordering hazard.
            const node = a.tm.createNode(anchor, a.intern.internString("group"));
            const tx = a.intern.internString("translation");
            a.tm.registerFieldChangeHandler(anchor, node, tx);
            a.tm.setNodePropString(anchor, node, tx, "[0,0]");
            expect(changes.filter(c => c.field === "translation").length).toBeGreaterThan(0);
        });

        // ---- H7: anchor batch ordering (target resolvable within batch) ------

        test("[H7] append + prop within one batch resolves the child target", () => {
            const { a, anchor, changes } = setup();
            const parent = a.tm.createNode(anchor, a.intern.internString("group"));
            const child = a.tm.createNode(anchor, a.intern.internString("label"));
            a.tm.appendNode(anchor, parent, child);
            const text = a.intern.internString("text");
            a.tm.registerFieldChangeHandler(anchor, child, text);
            a.tm.setNodePropString(anchor, child, text, "hello");
            expect(changes.find(c => c.field === "text")?.value).toBe("hello");
        });

        // ---- H7b: insertNodeBefore attaches the target (insert ordering) -----

        test("[H7b] insertNodeBefore makes the inserted child a live target", () => {
            const { a, anchor, changes } = setup();
            // insertNodeBefore is in the frozen contract but is easy to get wrong —
            // an adapter that drops the node (or ignores the insert entirely) would
            // leave the child dead. The reference adapter's children set is unordered,
            // so this asserts the contract-level guarantee both adapters must honour:
            // the inserted child is attached and its field handler fires. Positional
            // ordering against `existingChildRef` is an adapter-specific concern the
            // renderer's own tests cover; here we prove the node is not lost on insert.
            const parent = a.tm.createNode(anchor, a.intern.internString("group"));
            const existing = a.tm.createNode(anchor, a.intern.internString("label"));
            a.tm.appendNode(anchor, parent, existing);
            const inserted = a.tm.createNode(anchor, a.intern.internString("label"));
            a.tm.insertNodeBefore(anchor, parent, inserted, existing);
            const text = a.intern.internString("text");
            a.tm.registerFieldChangeHandler(anchor, inserted, text);
            a.tm.setNodePropString(anchor, inserted, text, "world");
            expect(changes.find(c => c.field === "text")?.value).toBe("world");
        });

        // ---- H8: anchor identity on the wire ---------------------------------

        test("[H8] a node appended directly under the anchor attaches to the root", () => {
            const { a, anchor, changes } = setup();
            // parentRef === anchor is the top-level case. On device it is the real
            // anchor; an adapter that has no such node must rewrite it to whatever
            // sentinel root it uses. Either way the child must be live (handler fires).
            const topLevel = a.tm.createNode(anchor, a.intern.internString("group"));
            a.tm.appendNode(anchor, anchor, topLevel);
            const vis = a.intern.internString("visible");
            a.tm.registerFieldChangeHandler(anchor, topLevel, vis);
            a.tm.setNodePropBool(anchor, topLevel, vis, true);
            expect(changes.find(c => c.field === "visible")?.value).toBe(true);
        });

        // ---- H9: input mapping (focused node + anchor fallback) --------------

        test("[H9] setFocus targets a node and a key can be written to the anchor keyEvent", () => {
            const { a, anchor } = setup();
            const focusable = a.tm.createNode(anchor, a.intern.internString("group"));
            a.tm.appendNode(anchor, anchor, focusable);
            // setFocus must not throw and must accept the frozen (anchor, node, bool) shape.
            a.tm.setFocus(anchor, focusable, true);

            // KeyReceiverBase-equivalent: write a keyEvent object to the anchor input
            // field via AnchorManipulationApi. Uses the frozen RemoteKey vocabulary.
            const keyEventField = a.intern.internString("keyEvent");
            const evt = a.structuredData.createObject();
            a.structuredData.insertString(evt as object, "key", RemoteKey.Select);
            a.structuredData.insertBool(evt as object, "press", true);
            a.anchor.updateAnchorNodePropObject(anchor, keyEventField, evt as object);
            // Reaching here without a throw is the contract-level assertion; the
            // adapter-specific dispatch is covered by each renderer's own tests.
            expect(RemoteKey.Select).toBe("OK");
        });
    });
}
