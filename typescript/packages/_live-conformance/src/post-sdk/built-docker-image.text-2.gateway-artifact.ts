// One part of the built Docker image's text matrices: this file's name picks
// its share of the native Google baseline and public text-stream cells (see
// gateway-artifact-parts.ts).
import { registerDockerTextMatrixPartV2 } from "./built-docker-image-artifact.js";

registerDockerTextMatrixPartV2(import.meta.url);
