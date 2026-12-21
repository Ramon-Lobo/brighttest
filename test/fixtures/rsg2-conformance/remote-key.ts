// Copyright (c) 2026 Roku, Inc.
// SPDX-License-Identifier: MIT

/**
 * RCButton-aligned remote key names delivered by the firmware via `onKeyEvent()`.
 *
 * Enum **member names** follow the firmware `RCButton` identifiers. Enum **values**
 * are the runtime key strings the app receives — NOT the ECP wire names used by
 * tooling (e.g. ECP sends `"Rev"` but the app receives `"rewind"`).
 *
 * Note: `Home` is excluded because it is not delivered to the app.
 *
 * | RCButton Enum   | Runtime Key (`RemoteKey` value) | Availability                                    |
 * |-----------------|---------------------------------|------------------------------------------------|
 * | Back            | `"back"`                        | Available on all remotes                        |
 * | Up              | `"up"`                          | Available on all remotes                        |
 * | Down            | `"down"`                        | Available on all remotes                        |
 * | Left            | `"left"`                        | Available on all remotes                        |
 * | Right           | `"right"`                       | Available on all remotes                        |
 * | Select          | `"OK"`                          | Available on all remotes                        |
 * | InstantReplay   | `"replay"`                      | Available on all remotes                        |
 * | Play            | `"play"`                        | Available on all remotes                        |
 * | Rev             | `"rewind"`                      | Available on all remotes                        |
 * | Fwd             | `"fastforward"`                 | Available on all remotes                        |
 * | Info            | `"options"`                     | Available on all remotes                        |
 * | Backspace       | `"backspace"`                   | Only available on some remotes in select markets |
 * | Search          | `"search"`                      | Only available on some remotes in select markets |
 * | Enter           | `"enter"`                       | Only available on some remotes in select markets |
 * | A               | `"A"`                           | Only available on some remotes in select markets |
 * | B               | `"B"`                           | Only available on some remotes in select markets |
 * | PlayOnly        | `"playonly"`                    | Only available on some remotes in select markets |
 * | Stop            | `"stop"`                        | Only available on some remotes in select markets |
 * | Guide           | `"guide"`                       | Only available on some remotes in select markets |
 * | ChannelUp       | `"channelup"`                   | Only available on some remotes in select markets |
 * | ChannelDown     | `"channeldown"`                 | Only available on some remotes in select markets |
 * | LastChannel     | `"lastchannel"`                 | Only available on some remotes in select markets |
 * | Partner         | `"partner"`                     | Only available on some remotes in select markets |
 * | Red             | `"red"`                         | Only available on some remotes in select markets |
 * | Green           | `"green"`                       | Only available on some remotes in select markets |
 * | Yellow          | `"yellow"`                      | Only available on some remotes in select markets |
 * | Blue            | `"blue"`                        | Only available on some remotes in select markets |
 * | Exit            | `"exit"`                        | Only available on some remotes in select markets |
 * | TV              | `"tv"`                          | Only available on some remotes in select markets |
 * | Pause           | `"pause"`                       | Only available on some remotes in select markets |
 * | WakeWord        | `"wakeword"`                    | Only available on some remotes in select markets |
 * | VirtualKeyboard | `"virtualkeyboard"`             | Only available on some remotes in select markets |
 *
 * @example
 * // Enum members (RCButton-aligned names):
 * onKey: { [RemoteKey.Select]: onPress(() => select()) }
 *
 * // Legacy runtime string literals remain valid:
 * onKey: { OK: onPress(() => select()) }
 */
export enum RemoteKey {
    // Available on all remotes
    Back = "back",
    Up = "up",
    Down = "down",
    Left = "left",
    Right = "right",
    Select = "OK",
    InstantReplay = "replay",
    Play = "play",
    Rev = "rewind",
    Fwd = "fastforward",
    Info = "options",
    // Only available on some remotes in select markets
    Backspace = "backspace",
    Search = "search",
    Enter = "enter",
    A = "A",
    B = "B",
    PlayOnly = "playonly",
    Stop = "stop",
    Guide = "guide",
    ChannelUp = "channelup",
    ChannelDown = "channeldown",
    LastChannel = "lastchannel",
    Partner = "partner",
    Red = "red",
    Green = "green",
    Yellow = "yellow",
    Blue = "blue",
    Exit = "exit",
    TV = "tv",
    Pause = "pause",
    WakeWord = "wakeword",
    VirtualKeyboard = "virtualkeyboard"
}

/**
 * Temporary hole that keeps {@link RemoteKeyName} from collapsing to `string`.
 *
 * `string & {}` is still any string, so existing call sites — including typos
 * and keys the enum does not list — keep compiling, and known names still
 * autocomplete. A future major release removes this alias and makes
 * {@link RemoteKeyName} the closed {@link KnownRemoteKeyName} union.
 *
 * @deprecated Will be removed in a future major release.
 */
export type RemoteKeyNameCompat = string & {};

/**
 * Firmware key the enum actually names: an enum member or its runtime literal.
 *
 * A future major release makes this the definition of {@link RemoteKeyName}.
 * Until then, {@link RemoteKeyName} also includes {@link RemoteKeyNameCompat}.
 */
export type KnownRemoteKeyName = RemoteKey | `${RemoteKey}`;

/**
 * Firmware `onKeyEvent` key string.
 *
 * Known names autocomplete. Arbitrary strings still type-check through the
 * deprecated {@link RemoteKeyNameCompat} alias for now.
 */
export type RemoteKeyName = KnownRemoteKeyName | RemoteKeyNameCompat;

/** Shape of a key event delivered to FocusBoundary `keyEvent` and similar APIs. */
export type RemoteKeyEvent = { key: RemoteKeyName; press: boolean };
