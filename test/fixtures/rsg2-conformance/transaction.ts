// Copyright (c) 2026 Roku, Inc.
// SPDX-License-Identifier: MIT

export interface TransactionApi {
    /** Error accessors are valid only during the callback; registering replaces the current handler. */
    setErrorCallback?: (callback: ((errorRef: number, count: number) => void) | null) => void;
    getErrorReason?: (errorRef: number, index: number) => number;
    getErrorMessage?: (errorRef: number, index: number) => string;
    getErrorNodeId?: (errorRef: number, index: number) => string | undefined;
    getErrorPropName?: (errorRef: number, index: number) => string | undefined;
    getErrorOperation?: (errorRef: number, index: number) => string | undefined;
    start: () => void;
    end: (txFlowId?: number) => void;
}
