#!/usr/bin/env node
// bridge-knowledge on a machine that runs a Bridge client (see knowledge-command.ts).
import { main } from '../knowledge-command.ts';
process.exitCode = await main(process.argv.slice(2));
