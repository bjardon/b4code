import { createEnvironmentCatalogAtoms } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "./runtime";

export const environmentCatalog = createEnvironmentCatalogAtoms(connectionAtomRuntime);

const EMPTY_HELD_ENVIRONMENTS: ReadonlySet<EnvironmentId> = new Set();

/** Enabled environments whose connections are transiently held (e.g. a stopped boat sandbox). */
export const heldConnectionEnvironmentIdsAtom = Atom.make(EMPTY_HELD_ENVIRONMENTS).pipe(
  Atom.withLabel("environment-catalog:held"),
);
