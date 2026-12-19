import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installation } from '../releases/release.ts';
// Bridge's state directory: BRIDGE_STATE of env, else state in the root of the installation when this code is an installed release (see
// release.ts), which keeps it outside the releases that come and go, else state in the Bridge directory. This file lives in releases/, one
// level under the Bridge directory, so that default climbs out of releases/ before going into the state/ directory beside it.
export const stateDir = (env = process.env, installed = installation()) =>
  env.BRIDGE_STATE ||
  (installed
    ? path.join(installed.root, 'state')
    : path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'state'));
