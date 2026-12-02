import live from './vitest.live.config.mts';

// Passthrough is a separate local run from the reviewed deployment matrix.
export default {
  ...live,
  test: {
    ...live.test,
    name: 'sdk-passthrough',
    include: ['passthrough/provider-passthrough.test.mjs'],
  },
};
