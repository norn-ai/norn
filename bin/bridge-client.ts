#!/usr/bin/env node
// The Bridge client of this machine (see client.ts).
import { main } from '../machines/client.ts';
main(process.argv.slice(2));
