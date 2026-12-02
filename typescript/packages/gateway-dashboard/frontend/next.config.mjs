// Build-time only. The standalone gateway serves out/; no Next server ships.
export default {
  output: 'export',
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
