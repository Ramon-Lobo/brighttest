// Copyright (c) 2026 Roku, Inc.
// SPDX-License-Identifier: MIT

import { TmArrayRef, TmNodeRef, TmObjectRef, TmStringRef } from "./tm-interface";

export interface StructuredDataApi {
    createObject: () => TmObjectRef | number;
    insertBool: (objectRef: TmObjectRef, propName: string | TmStringRef, value: boolean) => void;
    insertNull: (objectRef: TmObjectRef, propName: string | TmStringRef) => void;
    insertInt: (objectRef: TmObjectRef, propName: string | TmStringRef, value: number) => void;
    insertFloat: (objectRef: TmObjectRef, propName: string | TmStringRef, value: number) => void;
    insertString: (objectRef: TmObjectRef, propName: string | TmStringRef, value: string) => void;
    insertObject: (objectRef: TmObjectRef, propName: string | TmStringRef, value: TmObjectRef) => void;
    insertArray: (objectRef: TmObjectRef, propName: string | TmStringRef, value: TmArrayRef) => void;
    insertNodeRef: (objectRef: TmObjectRef, propName: string | TmStringRef, value: TmNodeRef) => void;
    createArray: () => TmArrayRef | number;
    appendBool: (arrayRef: TmArrayRef, value: boolean) => void;
    appendNull: (arrayRef: TmArrayRef) => void;
    appendInt: (arrayRef: TmArrayRef, value: number) => void;
    appendFloat: (arrayRef: TmArrayRef, value: number) => void;
    appendString: (arrayRef: TmArrayRef, value: string | TmStringRef) => void;
    appendObject: (arrayRef: TmArrayRef, value: TmObjectRef) => void;
    appendArray: (arrayRef: TmArrayRef, value: TmArrayRef) => void;
    appendNodeRef: (arrayRef: TmArrayRef, value: TmNodeRef) => void;
    // helper functions
    getArray: (arrayRef: TmArrayRef | number) => unknown[] | undefined;
    getObject: (objectRef: TmObjectRef | number) => Record<string, unknown> | undefined;
}
