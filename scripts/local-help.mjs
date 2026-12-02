// `npm run help`: the commands the repository root offers for running the
// gateway locally. It runs before any build, so it imports nothing.

console.log(`Tokedex gateway: local commands

Run these from the repository root, with npm or pnpm.

  npm install            Install dependencies
  npm start              Build, then start the gateway at http://127.0.0.1:4000
  npm run build          Build the dashboard and gateway without starting them
  npm run help           Show this help

Settings
  Copy .env.example to .env and fill in what you need. Every value is
  optional: the gateway starts without provider keys and generates its own
  master key on first start.

State
  The gateway keeps its state and master key in ~/.tokedex.

More
  node typescript/packages/gateway/dist/cli.js --help
                         Every gateway command and option (after a build)
  http://127.0.0.1:4000/docs/
                         The user manual, served by the running gateway`);
