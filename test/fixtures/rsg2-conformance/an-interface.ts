// Copyright (c) 2026 Roku, Inc.
// SPDX-License-Identifier: MIT

import type { InternedStringRef } from "./intern-interface";

export type AnNodeRef = object;
export type AnArrayRef = object;
export type AnObjectRef = object;

export interface AnchorManipulationApi {
    createAnchorNode: (componentName: InternedStringRef, ref: AnNodeRef) => void;
    removeAnchorNode: (ref: AnNodeRef) => void;
    // remove all anchor nodes
    removeAllAnchorNodes: () => void; // helper method
    // updates
    updateAnchorNodePropBool: (anchorNodeRef: AnNodeRef, inputFieldName: InternedStringRef, value: boolean) => void;
    updateAnchorNodePropInt: (anchorNodeRef: AnNodeRef, inputFieldName: InternedStringRef, value: number) => void;
    updateAnchorNodePropFloat: (anchorNodeRef: AnNodeRef, inputFieldName: InternedStringRef, value: number) => void;
    updateAnchorNodePropString: (anchorNodeRef: AnNodeRef, inputFieldName: InternedStringRef, value: string) => void;
    updateAnchorNodePropObject: (
        anchorNodeRef: AnNodeRef,
        inputFieldName: InternedStringRef,
        value: AnObjectRef
    ) => void;
    updateAnchorNodePropArray: (anchorNodeRef: AnNodeRef, inputFieldName: InternedStringRef, value: AnArrayRef) => void;
    // event interest
    registerAnchorNodeEventListener: (anchorNodeRef: AnNodeRef, outputFieldName: InternedStringRef) => void;
    unregisterAnchorNodeEventListener: (anchorNodeRef: AnNodeRef, outputFieldName: InternedStringRef) => void;
}

export interface AnchorManipulationEventApi {
    onAnchorNodeBoolPropChange: (anchorNodeRef: AnNodeRef, outputFieldName: InternedStringRef, value: boolean) => void;
    onAnchorNodeNullPropChange: (anchorNodeRef: AnNodeRef, outputFieldName: InternedStringRef) => void;
    onAnchorNodeIntPropChange: (anchorNodeRef: AnNodeRef, outputFieldName: InternedStringRef, value: number) => void;
    onAnchorNodeFloatPropChange: (anchorNodeRef: AnNodeRef, outputFieldName: InternedStringRef, value: number) => void;
    onAnchorNodeStringPropChange: (anchorNodeRef: AnNodeRef, outputFieldName: InternedStringRef, value: string) => void;
    onAnchorNodeObjectPropChange: (
        anchorNodeRef: AnNodeRef,
        outputFieldName: InternedStringRef,
        value: AnObjectRef
    ) => void;
    onAnchorNodeArrayPropChange: (
        anchorNodeRef: AnNodeRef,
        outputFieldName: InternedStringRef,
        value: AnArrayRef
    ) => void;
}
