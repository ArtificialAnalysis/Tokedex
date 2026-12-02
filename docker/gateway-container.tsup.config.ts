import { fileURLToPath } from 'node:url';

const entrypoint = fileURLToPath(new URL('./gateway-entrypoint.ts', import.meta.url));
const outDir = fileURLToPath(
  new URL('../typescript/packages/gateway/dist', import.meta.url)
);

export default {
  entry: {
    'container-entrypoint': entrypoint,
  },
  outDir,
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  noExternal: [/^@tokedex\//],
  external: ['node:sqlite', 'hono', '@hono/node-server', 'yaml', 'zod', 'pg', 'kysely', 'ioredis', 'nodemailer'],
  dts: false,
  // The normal gateway bundle supplies the package main/bin entrypoints first;
  // this pass adds the container bootstrap without deleting those files.
  clean: false,
  splitting: false,
  sourcemap: false,
  shims: false,
  removeNodeProtocol: false,
};
