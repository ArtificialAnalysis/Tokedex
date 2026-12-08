import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';

// Help text names the command it was invoked as, read at import. Document `tdx`, the name the docs
// lead with, when the package declares it; otherwise command-name.ts falls back to the first bin name.
process.argv[1] = 'tdx';
const { usage } = await import('../src/help.js');
const { commandSchema, publicSchema, sharedHelpText } = await import('../src/schema.js');
const { commandName } = await import('../src/command-name.js');
const { NAV_MODULE, REFERENCE_DIRECTORY, renderReference } = await import('./reference-markdown.js');

// Section titles for the shared paragraphs, in the order the command reference lists them.
const noteTitles: Record<keyof typeof sharedHelpText, string> = {
  maskedRead: 'Masked read output',
  maskedWrite: 'Masked write output',
  publicRequestSafety: 'Checked request values',
  tooLongNote: 'Values too long to print',
  peopleSafety: 'People and role commands',
  inviteSafety: 'Invitation links',
  workspaceRead: 'Workspace reads',
  workspaceWrite: 'Workspace changes',
  stagedApproval: 'Staged binding changes',
  catalogueRead: 'Catalogue reads',
  catalogueWrite: 'Catalogue changes',
  publication: 'Catalogue republishing',
  observedSafety: 'Observability filters and output',
  alertOutputSafety: 'Alert output',
  eventSafety: 'Audit event fields',
  identityValues: 'Sign-in settings output',
};
const notes = Object.entries(noteTitles).map(([id, title]) => ({ id, title, text: sharedHelpText[id as keyof typeof sharedHelpText] }));
if (Object.keys(sharedHelpText).some((id) => !(id in noteTitles))) throw new Error('Every shared help paragraph needs a section title in scripts/reference.ts.');

const files = renderReference({
  name: commandName, root: publicSchema.root, globalOptions: commandSchema.globalOptions, exitCodes: commandSchema.exitCodes,
  successVersion: commandSchema.successVersion, helpVersion: commandSchema.helpVersion, notes, usage,
});

const site = new URL('../../../../docs-website/', import.meta.url);
const directory = new URL(`${REFERENCE_DIRECTORY}/`, site);
const pages = new Set([...files.keys()].filter((path) => path.startsWith(`${REFERENCE_DIRECTORY}/`)).map((path) => path.slice(REFERENCE_DIRECTORY.length + 1)));
const existing = async () => (await readdir(directory).catch(() => [] as string[])).filter((file) => file.endsWith('.md'));
if (process.argv.includes('--check')) {
  const stale = (await existing()).filter((file) => !pages.has(file)).map((file) => `${REFERENCE_DIRECTORY}/${file}`);
  const changed: string[] = [];
  for (const [path, content] of files) {
    if (await readFile(new URL(path, site), 'utf8').catch(() => null) !== content) changed.push(path);
  }
  if (stale.length || changed.length) {
    throw new Error(`CLI reference is stale (${[...changed, ...stale].join(', ')}). Run pnpm --filter @tokedex/cli docs:generate.`);
  }
  console.log('CLI reference is current.');
} else {
  await mkdir(directory, { recursive: true });
  await mkdir(new URL('.', new URL(NAV_MODULE, site)), { recursive: true });
  for (const file of await existing()) if (!pages.has(file)) await rm(new URL(file, directory));
  for (const [path, content] of files) await writeFile(new URL(path, site), content);
  console.log(`Generated the CLI reference: ${pages.size} pages.`);
}
