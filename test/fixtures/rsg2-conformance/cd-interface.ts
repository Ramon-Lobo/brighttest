// Copyright (c) 2026 Roku, Inc.
// SPDX-License-Identifier: MIT

import { InternedStringRef } from "./intern-interface";

export interface ComponentDeclaration {
    declareComponent(
        componentName: InternedStringRef,
        baseComponentName: InternedStringRef,
        libraryName?: InternedStringRef
    ): void;
    addBooleanField(
        componentName: InternedStringRef,
        fieldName: InternedStringRef,
        optional: boolean,
        output: boolean
    ): void;
    addIntField(
        componentName: InternedStringRef,
        fieldName: InternedStringRef,
        optional: boolean,
        output: boolean
    ): void;
    addFloatField(
        componentName: InternedStringRef,
        fieldName: InternedStringRef,
        optional: boolean,
        output: boolean
    ): void;
    addStringField(
        componentName: InternedStringRef,
        fieldName: InternedStringRef,
        optional: boolean,
        output: boolean
    ): void;
    addObjectField(
        componentName: InternedStringRef,
        fieldName: InternedStringRef,
        optional: boolean,
        output: boolean
    ): void;
    addArrayField(
        componentName: InternedStringRef,
        fieldName: InternedStringRef,
        optional: boolean,
        output: boolean
    ): void;
    commit(): void;
}
