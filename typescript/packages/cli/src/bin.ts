#!/usr/bin/env node
import { outputAbandoned, run } from './main.js';

process.exitCode = await run(process.argv.slice(2));
// A line write to a stdout nobody reads would keep the process alive after a stopped stream.
if (outputAbandoned()) process.exit();
