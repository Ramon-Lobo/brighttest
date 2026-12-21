// Copyright (c) 2026 Roku, Inc.
// SPDX-License-Identifier: MIT

import { AnNodeRef } from "./an-interface";
import { DomNode } from "./types";

export type TmObjectRef = object;
export type TmArrayRef = object;
export type TmNodeRef = object;
export type TmStringRef = object;
export type TmFunction = () => void;
export type TmValue = TmArrayRef | TmObjectRef | TmStringRef | boolean | number | string | TmFunction | DomNode;

export interface TreeManipulationApi {
    createNode: (anchorNodeRef: AnNodeRef, nodeName: TmStringRef) => TmNodeRef;
    appendNode: (anchorNodeRef: AnNodeRef, parentRef: TmNodeRef, childRef: TmNodeRef) => void;
    insertNodeBefore: (
        anchorNodeRef: AnNodeRef,
        parentRef: TmNodeRef,
        newChildRef: TmNodeRef,
        existingChildRef: TmNodeRef
    ) => void;
    removeNode: (anchorNodeRef: AnNodeRef, parentRef: TmNodeRef, childRef: TmNodeRef) => void;

    // individual prop updates
    setNodePropNull: (anchorNodeRef: AnNodeRef, nodeRef: TmNodeRef, propName: TmStringRef) => void;
    setNodePropBool: (anchorNodeRef: AnNodeRef, nodeRef: TmNodeRef, propName: TmStringRef, propValue: boolean) => void;
    setNodePropInt: (anchorNodeRef: AnNodeRef, nodeRef: TmNodeRef, propName: TmStringRef, propValue: number) => void;
    setNodePropFloat: (anchorNodeRef: AnNodeRef, nodeRef: TmNodeRef, propName: TmStringRef, propValue: number) => void;
    setNodePropString: (anchorNodeRef: AnNodeRef, nodeRef: TmNodeRef, propName: TmStringRef, propValue: string) => void;
    setNodePropObject: (
        anchorNodeRef: AnNodeRef,
        nodeRef: TmNodeRef,
        propName: TmStringRef,
        propValue: TmObjectRef
    ) => void;
    setNodePropArray: (
        anchorNodeRef: AnNodeRef,
        nodeRef: TmNodeRef,
        propName: TmStringRef,
        propValue: TmArrayRef
    ) => void;
    setNodePropNodeRef: (
        anchorNodeRef: AnNodeRef,
        nodeRef: TmNodeRef,
        propName: TmStringRef,
        propValue: TmNodeRef
    ) => void;
    removeNodeProp: (anchorNodeRef: AnNodeRef, nodeRef: TmNodeRef, propName: TmStringRef) => void;

    // multiple props
    updateNodeProps: (anchorNodeRef: AnNodeRef, nodeRef: TmNodeRef, props: TmObjectRef) => void;
    removeNodeProps: (anchorNodeRef: AnNodeRef, nodeRef: TmNodeRef, props: TmObjectRef) => void;

    // Focus operations
    setFocus: (anchorNodeRef: AnNodeRef, nodeRef: TmNodeRef, focus: boolean) => void;

    // event interest
    registerFieldChangeHandler: (anchorNodeRef: AnNodeRef, nodeRef: TmNodeRef, propName: TmStringRef) => void;
    unregisterFieldHandler: (anchorNodeRef: AnNodeRef, nodeRef: TmNodeRef, propName: TmStringRef) => void;
}

export interface NodeFieldChangeEvent {
    onNodeNullFieldChange: (anchorNodeRef: AnNodeRef, nodeRef: TmNodeRef, fieldRef: TmStringRef) => void;
    onNodeBoolFieldChange: (
        anchorNodeRef: AnNodeRef,
        nodeRef: TmNodeRef,
        fieldRef: TmStringRef,
        value: boolean
    ) => void;
    onNodeIntFieldChange: (anchorNodeRef: AnNodeRef, nodeRef: TmNodeRef, fieldRef: TmStringRef, value: number) => void;
    onNodeFloatFieldChange: (
        anchorNodeRef: AnNodeRef,
        nodeRef: TmNodeRef,
        fieldRef: TmStringRef,
        value: number
    ) => void;
    onNodeStringFieldChange: (
        anchorNodeRef: AnNodeRef,
        nodeRef: TmNodeRef,
        fieldRef: TmStringRef,
        value: string
    ) => void;
    onNodeObjectFieldChange: (
        anchorNodeRef: AnNodeRef,
        nodeRef: TmNodeRef,
        fieldRef: TmStringRef,
        valueRef: TmObjectRef
    ) => void;
    onNodeArrayFieldChange: (
        anchorNodeRef: AnNodeRef,
        nodeRef: TmNodeRef,
        fieldRef: TmStringRef,
        valueRef: TmArrayRef
    ) => void;
}
