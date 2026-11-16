#!/usr/bin/env node
// bin/msgbox.mjs — CLI 入口（ESM）。
import { run } from '../src/cli.js';

const code = await run(process.argv.slice(2));
process.exitCode = code;
