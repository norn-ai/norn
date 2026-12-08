#!/usr/bin/env node
// norn on a machine (see norn-command.ts).
import { main } from '../releases/norn-command.ts';
process.exitCode = await main(process.argv.slice(2));
