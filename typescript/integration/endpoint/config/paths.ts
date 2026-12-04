import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CONFIG_ROOT = dirname(fileURLToPath(import.meta.url));

export const INTEGRATION_ROOT = resolve(CONFIG_ROOT, "..");
export const TYPESCRIPT_ROOT = resolve(INTEGRATION_ROOT, "../..");
// The endpoint harness reads the reviewed catalogue, the input of the compiled
// Worker discovery contract, rather than importing the Worker discovery
// implementation it is validating. Its `compiled` section is the compiled
// authority and its `modelMetadata` section holds the sealed list prices a
// live record run's spend guard charges calls at.
export const CATALOGUE_PATH = join(
  TYPESCRIPT_ROOT,
  "catalogue",
  "production",
  "expected",
  "compiled.v1.json",
);
// The test catalogue: synthetic fixture models, so a production refresh never moves it.
export const TEST_CATALOGUE_PATH = join(
  TYPESCRIPT_ROOT,
  "catalogue",
  "test",
  "expected",
  "compiled.v1.json",
);

const LOCAL_ROOT = join(INTEGRATION_ROOT, ".local");
export const ARTIFACT_ROOT = join(LOCAL_ROOT, "runs");
export const RUNTIME_ROOT = join(LOCAL_ROOT, "runtime");
export const ARTIFACT_ROOT_ENV = "AA_ROUTER_INTEGRATION_ARTIFACT_ROOT";

/** A recorder may send the suite and reporter to its own private directory. */
export function endpointRunRoots(environment = process.env) {
  const artifactRoot = environment[ARTIFACT_ROOT_ENV];
  if (artifactRoot === undefined) {
    return { artifactRoot: ARTIFACT_ROOT, runtimeRoot: RUNTIME_ROOT };
  }
  if (!isAbsolute(artifactRoot)) {
    throw new Error("The endpoint artifact root must be an absolute path");
  }
  return { artifactRoot, runtimeRoot: join(artifactRoot, "runtime") };
}

/** The name each cell's working directory starts with, under the system temporary directory. */
export const CELL_WORKSPACE_PREFIX = "aa-router-endpoint-cell-";
export const MOCKGEN_ROOT = join(LOCAL_ROOT, "mockgen");
export const GATE_ROOT = join(LOCAL_ROOT, "gate");
export const MANAGED_PYTHON_ROOT = join(LOCAL_ROOT, "python");

export const PYTHON_PROJECT = join(INTEGRATION_ROOT, "python");
export const STIRRUP_DRIVER = join(
  INTEGRATION_ROOT,
  "clients",
  "stirrup-live-matrix.py",
);

export const EPHEMERAL_REMOVE_OPTIONS = Object.freeze({
  force: true,
  maxRetries: 20,
  recursive: true,
  retryDelay: 100,
});
