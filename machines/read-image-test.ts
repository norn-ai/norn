import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assert, machineFixture, type Thrown } from '../testing/fixtures.ts';
import { maxImageBytes } from './read-image.ts';

// The first bytes of each format that a reply may show, followed by some content.
const formats: [string, Buffer][] = [
  ['png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest')])],
  ['jpeg', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('rest')])],
  ['gif87', Buffer.from('GIF87a rest')],
  ['gif89', Buffer.from('GIF89a rest')],
  ['webp', Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 2, 3, 4]), Buffer.from('WEBPVP8 ')])],
];

async function withFiles(check: (read: (p: string) => Promise<{ body: string }>, dir: string) => Promise<void>) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-read-image-'))),
    f = await machineFixture({ env: { HOME: dir } });
  try {
    await check((p) => f.ops.readImage(f.m, p), dir);
  } finally {
    await f.close();
    fs.rmSync(dir, { recursive: true });
  }
}
const refusedWith = (message: RegExp) => (e: Thrown) => e.code === 'refused' && message.test(e.message);

test('readImage resolves to the bytes of a PNG, JPEG, GIF or WebP file, judged by its first bytes and not by its name', async () => {
  await withFiles(async (read, dir) => {
    for (const [name, bytes] of formats) {
      fs.writeFileSync(path.join(dir, `file.dat`), bytes);
      const result = await read(path.join(dir, 'file.dat'));
      assert.deepEqual(Buffer.from(result.body, 'base64'), bytes, name);
    }
  });
});

test('readImage refuses a file of another format, whatever its extension says, and an empty one', async () => {
  await withFiles(async (read, dir) => {
    fs.writeFileSync(path.join(dir, 'fake.png'), 'just text');
    fs.writeFileSync(path.join(dir, 'vector.png'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    fs.writeFileSync(path.join(dir, 'riff.webp'), Buffer.from('RIFF....WAVEfmt '));
    fs.writeFileSync(path.join(dir, 'empty.png'), '');
    for (const name of ['fake.png', 'vector.png', 'riff.webp', 'empty.png'])
      await assert.rejects(read(path.join(dir, name)), refusedWith(/不是 PNG、JPEG、GIF 或 WebP 图片/), name);
  });
});

test('readImage refuses a file over 10 MB without sending it, and takes one of exactly 10 MB', async () => {
  await withFiles(async (read, dir) => {
    const png = formats[0][1];
    const exact = Buffer.alloc(maxImageBytes);
    png.copy(exact);
    fs.writeFileSync(path.join(dir, 'exact.png'), exact);
    assert.equal(Buffer.from((await read(path.join(dir, 'exact.png'))).body, 'base64').length, maxImageBytes);
    fs.writeFileSync(path.join(dir, 'big.png'), Buffer.concat([exact, Buffer.from('x')]));
    await assert.rejects(read(path.join(dir, 'big.png')), refusedWith(/超过 10 MB/));
  });
});

test('readImage refuses a symbolic link, also one to an image, a directory and a device, and says when the file is missing', async () => {
  await withFiles(async (read, dir) => {
    fs.writeFileSync(path.join(dir, 'real.png'), formats[0][1]);
    fs.symlinkSync(path.join(dir, 'real.png'), path.join(dir, 'link.png'));
    fs.mkdirSync(path.join(dir, 'folder.png'));
    await assert.rejects(read(path.join(dir, 'link.png')), refusedWith(/符号链接/));
    await assert.rejects(read(path.join(dir, 'folder.png')), refusedWith(/不是普通文件/));
    await assert.rejects(read('/dev/zero'), refusedWith(/不是普通文件/));
    await assert.rejects(read(path.join(dir, 'gone.png')), refusedWith(/文件不存在/));
  });
});

test('readImage takes an absolute path only', async () => {
  await withFiles(async (read) => {
    for (const bad of ['relative/a.png', './a.png', '', 'https://example.com/a.png'])
      await assert.rejects(read(bad), (e: Thrown) => e.code === 'invalid_params', bad);
  });
});
