// The text of conformance/parity/authorities.v1.json: every sealed authority
// the cases serve, and the installed catalogue files they were taken from.
import { CATALOGUE_FILES, fileDigest, packAuthorities } from '../../../../sdk/src/parity.fixtures.js';

export const authoritiesFile = (authorities: ReadonlyMap<string, unknown>): string =>
  packAuthorities(authorities, Object.fromEntries(CATALOGUE_FILES.map((path) => [path, fileDigest(path)])));
