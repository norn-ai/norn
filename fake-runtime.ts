// A runtime module for tests of the commands (bridge-task, bridge-message, bridge-schedule), which ask the runtime of the client's config
// file which agent runs them (see command-agent.ts). The agent it finds is the one in FAKE_AGENT of the command's environment; without
// it the runtime says there is none. The other operations are never called.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const moduleSource = `
const refuse = async () => { throw Error('not used by the command tests'); };
export default () => ({
  name: 'fake-runtime',
  start: refuse, list: refuse, prompt: refuse, replies: refuse, toolCalls: refuse, requests: refuse,
  answer: refuse, interrupt: refuse, close: refuse, claim: refuse, release: refuse,
  caller: (env) => env.FAKE_AGENT ? { agent: env.FAKE_AGENT } : { reason: 'no agent runs this command' },
});
`;

// The config file of a client whose runtime is that module, in a directory of its own that goes when the process ends.
let configFile: string | undefined;
export function fakeRuntimeConfig() {
  if (configFile) return configFile;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-fake-runtime-'));
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  const module = path.join(dir, 'runtime.mjs');
  fs.writeFileSync(module, moduleSource);
  configFile = path.join(dir, 'client.json');
  const config = { url: 'ws://127.0.0.1:9/api/client', token: 't', runtime: { module } };
  fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  return configFile;
}
