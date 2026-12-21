// Copyright (c) 2026 Roku, Inc.
// SPDX-License-Identifier: MIT

import { AnchorManipulationApi } from "./an-interface";
import { StructuredDataApi } from "./sd-interface";
import { NodeFieldChangeEvent } from "./tm-interface";

export interface SetupApi {
    initApiObject: (params: {
        anchorNode: AnchorManipulationApi;
        structuredData: StructuredDataApi;
        treeManipulation: NodeFieldChangeEvent;
    }) => void;
}
