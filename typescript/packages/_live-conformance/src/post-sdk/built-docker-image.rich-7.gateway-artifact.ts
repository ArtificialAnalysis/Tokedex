// One part of the built Docker image's public rich matrix: this file's name
// picks its share of the rich representatives (see gateway-artifact-parts.ts).
import { registerDockerRichMatrixPartV2 } from "./built-docker-image-artifact.js";

registerDockerRichMatrixPartV2(import.meta.url);
