// Copyright (c) 2026 Roku, Inc.
// SPDX-License-Identifier: MIT

export type InternedStringRef = object;

export interface InternStringApi {
    internString: (str: string) => InternedStringRef;

    // helper methods. Not part of the interface
    // getStringByInternedRef: (ref: InternedStringRef) => string | undefined;
    // getInternedStringRef: (str: string) => InternedStringRef;
}
