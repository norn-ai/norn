import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MachineFiles } from './machine-files.ts';
import { assert, machineFixture, removeDir } from '../testing/fixtures.ts';

test('an image that a reply names is read on its machine as its bytes', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'norn-machine-files-')));
  const f = await machineFixture({ env: { HOME: dir } });
  try {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest')]);
    fs.writeFileSync(path.join(dir, 'chart.png'), png);
    const files = new MachineFiles(f.ops);
    assert.deepEqual(await files.readImage(f.m, path.join(dir, 'chart.png')), png);
  } finally {
    await f.close();
    removeDir(dir);
  }
});
