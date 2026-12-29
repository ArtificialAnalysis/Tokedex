// A secret with a value in a file everyone can read is a known secret, and
// people run what they copied. Setup makes each one or asks for it.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const SECRET = String.raw`[A-Z][A-Z0-9_]*(?:KEY|SECRET|PASSWORD|TOKEN|VERIFIER_ROOT)`;
/** The bundled database is on Compose's own network, and no port of it is published. */
const REVIEWED = ['compose.self-host.yaml: TOKEDEX_POSTGRES_PASSWORD'];

const files = ['.', 'docker', 'helm/tokedex', 'helm/tokedex/templates'].flatMap((folder) => readdirSync(`${root}${folder}`)
  .filter((name) => /^\.env.*example$|\.ya?ml$|^Dockerfile/u.test(name)).map((name) => (folder === '.' ? name : `${folder}/${name}`)));

test('no file people copy or run holds a secret', () => {
  expect(files).toEqual(expect.arrayContaining(['.env.example', 'docker/.env.self-host.example', 'compose.yaml', 'helm/tokedex/values.yaml']));
  const found = files.flatMap((file) => {
    const text = readFileSync(`${root}${file}`, 'utf8');
    return [
      // NAME=value and NAME: value, commented out or not; ${NAME} and {{ .Values }} pass on what someone chose.
      ...text.matchAll(new RegExp(String.raw`^[\s#-]*(?:ENV\s+|ARG\s+)?(${SECRET})(?:=|:[ \t]+)["']?(?=[^\s"'$\{<])`, 'gmu')),
      ...text.matchAll(new RegExp(String.raw`\$\{(${SECRET}):?-[^}]`, 'gu')),
    ].map(([, name]) => `${file}: ${name}`);
  });
  expect([...new Set(found)]).toEqual(REVIEWED);
});
