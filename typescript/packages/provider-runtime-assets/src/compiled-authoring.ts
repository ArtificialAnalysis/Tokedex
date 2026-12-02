import { getInstalledAuthoring } from "./installed-authoring.js";

/** Mutable gateway authoring retains its eager validation and runtime sibling checks. */
export const COMPILED_GATEWAY_AUTHORING = getInstalledAuthoring();
