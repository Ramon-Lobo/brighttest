// Copyright (c) 2026 Roku, Inc.
// SPDX-License-Identifier: MIT

/**
 * Runtime callback passed to an uncaught-exception capture handler.
 *
 * Call `done(false)` to resume the event loop without exiting the plugin.
 * Call `done(true)` or `done()` to exit (default runtime behavior).
 */
export type DoneCallback = (exit?: boolean) => void;

export interface ProcessApi {
    /**
     * Registers a callback for uncaught exceptions.
     *
     * Call `done(false)` to resume the event loop without exiting the plugin.
     * Call `done(true)` or `done()` to exit (default runtime behavior).
     */
    setUncaughtExceptionCaptureCallback: (callback: (error: Error, done: DoneCallback) => void) => void;
    setUnhandledRejectionCallback: (callback: (id: number, error: Error) => void) => void;
}
