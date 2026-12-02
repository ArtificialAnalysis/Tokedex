import { appendFileSync } from 'node:fs';
import type { Reporter, TestModule } from 'vitest/node';

export default class FlakyRetryReporter implements Reporter {
  onTestRunEnd(modules: ReadonlyArray<TestModule>): void {
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (!summary) return;
    const lines: string[] = [];
    for (const module of modules) {
      for (const test of module.children.allTests('passed')) {
        const retries = test.diagnostic()?.retryCount ?? 0;
        if (retries === 0) continue;
        const name = JSON.stringify(`${module.relativeModuleId} > ${test.fullName}`).replaceAll('`', '\\u0060');
        lines.push(`- \`${name}\` (attempt ${retries + 1})`);
      }
    }
    if (lines.length > 0) appendFileSync(summary, `\n### Vitest tests that passed on retry\n\n${lines.sort().join('\n')}\n`);
  }
}
