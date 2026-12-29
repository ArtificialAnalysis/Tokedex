import { definePackageConfig } from '../../vitest.shared.ts';

// The cross-language matrix is separate from the committed regression corpus.
const config = definePackageConfig(import.meta.url, { test: { name: 'parity:compatibility' } });
config.test!.include = ['src/compiled/parity/compatibility.matrix.mjs'];
export default config;
