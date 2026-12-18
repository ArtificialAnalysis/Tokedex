// Build-time only. The standalone gateway serves out/; no Next server ships.
export default {
  output: 'export',
  // A release retry must reproduce the published gateway archive.
  generateBuildId: () => process.env.TOKEDEX_DASHBOARD_BUILD_ID ?? null,
  trailingSlash: true,
  poweredByHeader: false,
  images: { unoptimized: true },
  // Startup builds use the lockfile. Dependency upgrades are maintained separately.
  experimental: { cpus: 2, externalDir: true, agentUpgrade: false },
  webpack(config) {
    config.resolve.extensionAlias = { '.js': ['.ts', '.tsx', '.js'] };
    return config;
  },
};
