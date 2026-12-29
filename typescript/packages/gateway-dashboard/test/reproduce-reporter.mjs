// Says, once a run ends, how to run each failed test again on its own: the
// same test, the same stress number (stress.mjs). In CI the job summary keeps it.
import { appendFileSync } from 'node:fs';
import { basename, relative } from 'node:path';

import { stressSeed } from './stress.mjs';

const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;

/** The command that runs `test` again, from the dashboard package. */
export function reproduceCommand({ title, file, repeatEachIndex }, seed = stressSeed()) {
  const stressed = seed === null ? '' : `TOKEDEX_TEST_STRESS=${seed + repeatEachIndex} `;
  // The title ends what `-g` matches against, unless the test has tags.
  return `${stressed}pnpm exec playwright test ${file} -g ${quote(title.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))}`;
}

export default class ReproduceReporter {
  #failed = new Map();

  onTestEnd(test, result) {
    if (result.status === test.expectedStatus || result.status === 'skipped' || result.status === 'interrupted') return;
    this.#failed.set(test, result);
  }

  onEnd() {
    if (this.#failed.size === 0) return;
    const lines = [...this.#failed].map(([test, result]) => {
      const file = basename(test.location.file);
      const trace = result.attachments.find((attachment) => attachment.name === 'trace')?.path;
      return { title: `${file}: ${test.title}`, command: reproduceCommand({ title: test.title, file, repeatEachIndex: test.repeatEachIndex }), trace: trace && relative(process.cwd(), trace) };
    });
    console.log(`\nTo run a failed test again, from typescript/packages/gateway-dashboard:\n${lines.map(({ title, command, trace }) => `\n  ${title}\n    ${command}${trace ? `\n    trace: ${trace}` : ''}`).join('\n')}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Failed browser tests\n\nRun one again from \`tokedex/typescript/packages/gateway-dashboard\`, or open its trace from this job's artifact with \`pnpm exec playwright show-trace <trace.zip>\`.\n\n${lines.map(({ title, command, trace }) => `- ${title}\n  \`\`\`sh\n  ${command}\n  \`\`\`${trace ? `\n  Trace: \`${trace}\`` : ''}`).join('\n')}\n`);
    }
  }
}
