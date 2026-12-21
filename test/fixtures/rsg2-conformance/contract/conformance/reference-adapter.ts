// Copyright (c) 2026 Roku, Inc.
// SPDX-License-Identifier: MIT

/**
 * Reference in-memory conformance adapter (FR1).
 *
 * This is NOT a production renderer. It is the minimal correct implementation of
 * the frozen TM v1 contract used to (a) prove the conformance suite itself is
 * green and internally consistent, and (b) serve as the template adapter authors
 * copy when wiring their real adapters into `runTmConformance`.
 *
 * It models exactly the invariants the nine hazards assert — subtree identity
 * dropping on removeNode, opaque string props, field-change fan-out through the
 * registered-handler set — and nothing more.
 */

import type {
    AnchorManipulationApi,
    InternedStringRef,
    InternStringApi,
    StructuredDataApi,
    TmArrayRef,
    TmNodeRef,
    TmObjectRef,
    TmStringRef,
    TreeManipulationApi
} from "../tm-v1";
import type { ConformanceAdapter, ConformanceProbe, FieldChangeRecord } from "./adapter";

interface Node {
    id: number;
    name: string;
    parent: number | null;
    children: Set<number>;
}

export function makeReferenceAdapter(): ConformanceAdapter {
    // --- string interner: canonical object ref per string ---
    const internByString = new Map<string, object>();
    const stringByRef = new WeakMap<object, string>();
    const intern: InternStringApi = {
        internString(str: string): InternedStringRef {
            let ref = internByString.get(str);
            if (!ref) {
                ref = { s: str };
                internByString.set(str, ref);
                stringByRef.set(ref, str);
            }
            return ref;
        }
    };
    const asString = (ref: TmStringRef | string): string =>
        typeof ref === "string" ? ref : (stringByRef.get(ref as object) ?? "");

    // --- node graph ---
    let nextId = 1024;
    const nodes = new Map<number, Node>();
    const refById = new Map<number, TmNodeRef>();
    const idByRef = new WeakMap<object, number>();
    const ANCHOR_ID = 0;
    let anchorRef: TmNodeRef | null = null;

    // handler registry: nodeId -> set of field names
    const handlers = new Map<number, Set<string>>();
    const listeners = new Set<(r: FieldChangeRecord) => void>();

    function idOf(ref: TmNodeRef): number {
        if (anchorRef && ref === anchorRef) return ANCHOR_ID;
        return idByRef.get(ref as object) ?? -1;
    }

    function emit(
        nodeRef: TmNodeRef,
        field: string,
        value: FieldChangeRecord["value"],
        kind: FieldChangeRecord["kind"]
    ): void {
        const id = idOf(nodeRef);
        if (!handlers.get(id)?.has(field)) return;
        const record: FieldChangeRecord = { nodeRef, field, value, kind };
        for (const l of listeners) l(record);
    }

    function forgetSubtree(rootId: number): void {
        const node = nodes.get(rootId);
        if (!node) return;
        for (const childId of [...node.children]) forgetSubtree(childId);
        handlers.delete(rootId);
        const ref = refById.get(rootId);
        if (ref) {
            idByRef.delete(ref as object);
            refById.delete(rootId);
        }
        nodes.delete(rootId);
    }

    const tm: TreeManipulationApi = {
        createNode(_anchor: TmNodeRef, nodeName: TmStringRef): TmNodeRef {
            const id = nextId++;
            const ref: TmNodeRef = { id };
            nodes.set(id, { id, name: asString(nodeName), parent: null, children: new Set() });
            refById.set(id, ref);
            idByRef.set(ref, id);
            return ref;
        },
        appendNode(_anchor, parentRef, childRef) {
            const pid = idOf(parentRef);
            const cid = idOf(childRef);
            const child = nodes.get(cid);
            if (!child) return;
            child.parent = pid;
            nodes.get(pid)?.children.add(cid);
        },
        insertNodeBefore(anchorNodeRef, parentRef, newChildRef) {
            tm.appendNode(anchorNodeRef, parentRef, newChildRef);
        },
        removeNode(_anchor, _parentRef, childRef) {
            const cid = idOf(childRef);
            const node = nodes.get(cid);
            if (node?.parent != null) nodes.get(node.parent)?.children.delete(cid);
            forgetSubtree(cid);
        },
        setNodePropNull(_a, nodeRef, propName) {
            emit(nodeRef, asString(propName), null, "null");
        },
        setNodePropBool(_a, nodeRef, propName, v) {
            emit(nodeRef, asString(propName), v, "bool");
        },
        setNodePropInt(_a, nodeRef, propName, v) {
            emit(nodeRef, asString(propName), v, "int");
        },
        setNodePropFloat(_a, nodeRef, propName, v) {
            emit(nodeRef, asString(propName), v, "float");
        },
        setNodePropString(_a, nodeRef, propName, v) {
            emit(nodeRef, asString(propName), v, "string");
        },
        setNodePropObject(_a, nodeRef, propName, v) {
            emit(nodeRef, asString(propName), v, "object");
        },
        setNodePropArray(_a, nodeRef, propName, v) {
            emit(nodeRef, asString(propName), v, "array");
        },
        setNodePropNodeRef(_a, nodeRef, propName, v) {
            emit(nodeRef, asString(propName), v, "object");
        },
        removeNodeProp(_a, nodeRef, propName) {
            emit(nodeRef, asString(propName), null, "null");
        },
        updateNodeProps() {
            /* aggregate op — no per-field emit needed for conformance */
        },
        removeNodeProps() {
            /* aggregate op */
        },
        setFocus() {
            /* focus state not observable via field changes; no-op is contract-valid */
        },
        registerFieldChangeHandler(_a, nodeRef, propName) {
            const id = idOf(nodeRef);
            let set = handlers.get(id);
            if (!set) {
                set = new Set();
                handlers.set(id, set);
            }
            set.add(asString(propName));
        },
        unregisterFieldHandler(_a, nodeRef, propName) {
            handlers.get(idOf(nodeRef))?.delete(asString(propName));
        }
    };

    const anchor: AnchorManipulationApi = {
        createAnchorNode() {
            /* anchor materialization handled by createAnchor() below */
        },
        removeAnchorNode() {},
        removeAllAnchorNodes() {},
        updateAnchorNodePropBool() {},
        updateAnchorNodePropInt() {},
        updateAnchorNodePropFloat() {},
        updateAnchorNodePropString() {},
        updateAnchorNodePropObject() {},
        updateAnchorNodePropArray() {},
        registerAnchorNodeEventListener() {},
        unregisterAnchorNodeEventListener() {}
    };

    // --- minimal StructuredData: plain JS objects/arrays behind opaque refs ---
    const structuredData: StructuredDataApi = {
        createObject: () => ({}) as TmObjectRef,
        insertBool: (o, k, v) => void ((o as Record<string, unknown>)[asString(k)] = v),
        insertNull: (o, k) => void ((o as Record<string, unknown>)[asString(k)] = null),
        insertInt: (o, k, v) => void ((o as Record<string, unknown>)[asString(k)] = v),
        insertFloat: (o, k, v) => void ((o as Record<string, unknown>)[asString(k)] = v),
        insertString: (o, k, v) => void ((o as Record<string, unknown>)[asString(k)] = v),
        insertObject: (o, k, v) => void ((o as Record<string, unknown>)[asString(k)] = v),
        insertArray: (o, k, v) => void ((o as Record<string, unknown>)[asString(k)] = v),
        insertNodeRef: (o, k, v) => void ((o as Record<string, unknown>)[asString(k)] = v),
        createArray: () => [] as unknown as TmArrayRef,
        appendBool: (a, v) => void (a as unknown[]).push(v),
        appendNull: a => void (a as unknown[]).push(null),
        appendInt: (a, v) => void (a as unknown[]).push(v),
        appendFloat: (a, v) => void (a as unknown[]).push(v),
        appendString: (a, v) => void (a as unknown[]).push(v),
        appendObject: (a, v) => void (a as unknown[]).push(v),
        appendArray: (a, v) => void (a as unknown[]).push(v),
        appendNodeRef: (a, v) => void (a as unknown[]).push(v),
        getArray: a => (Array.isArray(a) ? (a as unknown[]) : undefined),
        getObject: o => (o && typeof o === "object" ? (o as Record<string, unknown>) : undefined)
    };

    const probe: ConformanceProbe = {
        onFieldChange(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        resolveString: ref => asString(ref),
        reset() {
            nodes.clear();
            refById.clear();
            handlers.clear();
            listeners.clear();
            nextId = 1024;
            anchorRef = null;
        }
    };

    return {
        tm,
        anchor,
        structuredData,
        intern,
        probe,
        createAnchor(): TmNodeRef {
            if (!anchorRef) anchorRef = { anchor: true };
            return anchorRef;
        }
    };
}
