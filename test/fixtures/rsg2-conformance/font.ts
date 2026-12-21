// Copyright (c) 2026 Roku, Inc.
// SPDX-License-Identifier: MIT
import { TmNodeRef } from "./tm-interface";

/**
 * The font measurement surface a renderer implementation programs against.
 *
 * These four metrics are the portable subset every renderer can produce exactly from a single
 * line of text and its font, with no dependency on the font file's own tables. This is the
 * interface the frozen contract (`@roku-sdk/interfaces/tm/v1`) pins, so the contract carries
 * only metrics with a guaranteed backing on every renderer.
 *
 * `FontMeasureApi` (below) extends this with the additional metrics the SceneGraph runtime
 * exposes; app and runtime code that wants those keeps using `FontMeasureApi`.
 */
export interface FontMeasure {
    /**
     * Get the width of text when rendered on a single line
     * @param text - The text to measure
     * @param maxWidth - Maximum width in pixels; text wider than this is truncated
     * @returns Width in pixels
     */
    getOneLineWidth(font: TmNodeRef, text: string, maxWidth: number): number;
    /**
     * Get the height of a single line of text
     * @returns Height in pixels
     */
    getOneLineHeight(font: TmNodeRef): number;
    /**
     * Get the font ascent (height above baseline)
     * @returns Ascent in pixels
     */
    getAscent(font: TmNodeRef): number;
    /**
     * Get the font descent (height below baseline)
     * @returns Descent in pixels
     */
    getDescent(font: TmNodeRef): number;
}

/**
 * The full font measurement surface the SceneGraph runtime exposes.
 *
 * Extends the portable {@link FontMeasure} with the three metrics that come from the font
 * file's own tables (`RoFont::GetMaxAdvance` / `GetUnderlineMetrics`) and are therefore only
 * available where those tables are read directly. SceneGraph apps, `getFontMeasure()` callers,
 * and the device adapter program against this. These three are intentionally absent from the
 * narrower {@link FontMeasure} the frozen contract pins, so the frozen property subset stays
 * to metrics every renderer can guarantee.
 */
export interface FontMeasureApi extends FontMeasure {
    /**
     * Get the maximum advance width for any character
     * @returns Maximum advance in pixels
     */
    getMaxAdvance(font: TmNodeRef): number;
    /**
     * Get the position for underline rendering
     * @returns Underline position in pixels
     */
    getUnderlinePosition(font: TmNodeRef): number;
    /**
     * Get the thickness for underline rendering
     * @returns Underline thickness in pixels
     */
    getUnderlineThickness(font: TmNodeRef): number;
    /**
     * Resolves once `font` can be measured with the metric methods above.
     *
     * Optional platform hook used by `@roku-sdk/runtime/font`'s `whenFontReady`
     * when present. The web runtime implements it; device firmware does not, and is not
     * expected to — a firmware font load status would be read by the SDK to supply this
     * hook, not provided by the platform. Kept off the frozen {@link FontMeasure} contract
     * so renderers are not required to implement it.
     *
     * @param font - Font node ref previously captured from a `<font>` element
     * @returns A promise that resolves when the font is measurable
     */
    whenReady?(font: TmNodeRef): Promise<void>;
}
