export const manualTestsEnabled = process.env.TOKEDEX_TEST_MANUAL === '1';

// Set this on the root and on each project. Vitest uses the root filter when
// collecting tests without running them and the project filter when running them.
export const manualVitestOptions = {
  tags: [{ name: 'manual' }],
  tagsFilter: [manualTestsEnabled ? 'manual' : '!manual'],
};
