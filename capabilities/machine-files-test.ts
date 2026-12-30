import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MachineFiles } from './machine-files.ts';
import { withNote } from '../sessions/input-note.ts';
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

test('the transcript of a conversation holds what was said, without the notes that norn put behind what the agent was told, and what the agent says of such a note stays', async () => {
  const noted = withNote('用 CSV', '还有一条待办\n- 1 要不要压缩？');
  const said = (text: string, from: 'owner' | 'agent' = 'owner') => ({ from, text, truncated: false as const });
  const files = new MachineFiles({
    readTranscript: async () => ({
      found: true,
      incomplete: false,
      entries: [
        said('先看一下'),
        said(noted),
        said('好的', 'agent'),
        // Two inputs that went to the agent together, and one that the machine cut within its note.
        said(noted + '\n\n再加一列'),
        { ...said(noted.slice(0, -12)), truncated: 'end' as const },
        said(noted + '\n\n这是我收到的附注', 'agent'),
      ],
    }),
  } as unknown as ConstructorParameters<typeof MachineFiles>[0]);
  const { entries } = await files.readTranscript(
    { id: 'm', name: 'machine-b', enabled: true },
    {
      kind: 'claude',
      sessionId: 's',
    },
  );
  assert.deepEqual(
    entries.map((e) => e.text),
    ['先看一下', '用 CSV', '好的', '用 CSV\n\n再加一列', '用 CSV', noted + '\n\n这是我收到的附注'],
  );
});
