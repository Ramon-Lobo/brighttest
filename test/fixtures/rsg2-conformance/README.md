# Roku TM v1 conformance fixture

Verbatim copy of the Tree Manipulation (TM) API v1 conformance suite and its reference adapter, plus the type files
they import, from Roku's `@roku-sdk/interfaces` package, version 2.20.0 (contract version `TM_CONTRACT_VERSION` 1.3.0).
Roku's MIT license is in `LICENSE` and every copied file keeps its `Copyright (c) 2026 Roku, Inc.` / `SPDX-License-Identifier: MIT` header.

Files copied unmodified: `contract/tm-v1.ts`, `contract/conformance/{adapter,reference-adapter,tm-conformance,index}.ts`,
and `{tm-interface,an-interface,sd-interface,intern-interface,cd-interface,transaction,setup,font,process,remote-key,types}.ts`.

This folder is test data. brighttest has no `@roku-sdk/*` dependency: the TypeScript files are transformed by vitest at test
time (type-only imports are erased), and nothing here is linted, formatted or type-checked by the repo. To refresh, copy the
same files from a newer package version, update the version above, and run `npm run test:unit`.
