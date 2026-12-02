console.error(
  'Direct gateway pack/publish is unsupported. Use `pnpm run package:tarball -- --pack-destination <directory>`.',
);
process.exitCode = 1;
