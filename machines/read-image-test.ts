import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import { assert, machineFixture, type Thrown } from '../testing/fixtures.ts';
import { maxImageBytes, maxOriginalImageBytes } from './read-image.ts';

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

// A PNG of random pixels, which does not compress, so that the file is larger than the limit of Feishu. The pixels may be translucent.
function noisePng(width: number, height: number, alpha?: number) {
  const png = new PNG({ width, height, deflateLevel: 0 });
  crypto.randomFillSync(png.data);
  if (alpha !== undefined) for (let i = 3; i < png.data.length; i += 4) png.data[i] = alpha;
  return PNG.sync.write(png, { deflateLevel: 0 });
}

test('readImage takes a file of exactly 10 MB as it is, and compresses a PNG over 10 MB into a JPEG of at most 10 MB that decodes', async () => {
  await withFiles(async (read, dir) => {
    const exact = Buffer.alloc(maxImageBytes);
    formats[0][1].copy(exact);
    fs.writeFileSync(path.join(dir, 'exact.png'), exact);
    assert.deepEqual(Buffer.from((await read(path.join(dir, 'exact.png'))).body, 'base64'), exact);

    const big = noisePng(1800, 1800);
    assert.ok(big.length > maxImageBytes);
    fs.writeFileSync(path.join(dir, 'big.png'), big);
    const body = Buffer.from((await read(path.join(dir, 'big.png'))).body, 'base64');
    assert.ok(body.length <= maxImageBytes, `${body.length} bytes`);
    const decoded = jpeg.decode(body, { useTArray: true });
    assert.equal(decoded.width, 1800);
    assert.equal(decoded.height, 1800);
  });
});

test('readImage shrinks the long edge of a large image to 2560 pixels and keeps its proportions', async () => {
  await withFiles(async (read, dir) => {
    const png = new PNG({ width: 5000, height: 2500 });
    for (let i = 0; i < png.data.length; i += 4) png.data.set([200, 100, 50, 255], i);
    const big = PNG.sync.write(png, { deflateLevel: 0 });
    assert.ok(big.length > maxImageBytes);
    fs.writeFileSync(path.join(dir, 'wide.png'), big);
    const decoded = jpeg.decode(Buffer.from((await read(path.join(dir, 'wide.png'))).body, 'base64'), {
      useTArray: true,
    });
    assert.equal(decoded.width, 2560);
    assert.equal(decoded.height, 1280);
  });
});

test('readImage puts a transparent PNG on white when it compresses it', async () => {
  await withFiles(async (read, dir) => {
    const png = new PNG({ width: 2000, height: 2000 });
    png.data.fill(0);
    const big = PNG.sync.write(png, { deflateLevel: 0 });
    assert.ok(big.length > maxImageBytes);
    fs.writeFileSync(path.join(dir, 'clear.png'), big);
    const decoded = jpeg.decode(Buffer.from((await read(path.join(dir, 'clear.png'))).body, 'base64'), {
      useTArray: true,
    });
    for (const at of [0, decoded.data.length / 2, decoded.data.length - 4])
      assert.ok(decoded.data[at] > 250 && decoded.data[at + 1] > 250 && decoded.data[at + 2] > 250, 'white');
  });
});

test('readImage compresses a JPEG over 10 MB too', async () => {
  await withFiles(async (read, dir) => {
    const raw = { width: 2400, height: 2400, data: crypto.randomBytes(2400 * 2400 * 4) };
    const big = jpeg.encode(raw, 100).data;
    assert.ok(big.length > maxImageBytes, `${big.length} bytes`);
    fs.writeFileSync(path.join(dir, 'photo.jpg'), big);
    const body = Buffer.from((await read(path.join(dir, 'photo.jpg'))).body, 'base64');
    assert.ok(body.length <= maxImageBytes);
    assert.equal(jpeg.decode(body, { useTArray: true }).width, 2400);
  });
});

test('readImage refuses a GIF or WebP over 10 MB and says that these cannot be compressed', async () => {
  await withFiles(async (read, dir) => {
    for (const [name, head] of [formats[2], formats[4]]) {
      const big = Buffer.alloc(maxImageBytes + 1);
      head.copy(big);
      fs.writeFileSync(path.join(dir, 'big.dat'), big);
      await assert.rejects(read(path.join(dir, 'big.dat')), refusedWith(/GIF 和 WebP 超过 10 MB，无法压缩/), name);
    }
  });
});

test('readImage refuses a file over the hard limit of 50 MB without reading it, and one that is not an image whatever its size', async () => {
  await withFiles(async (read, dir) => {
    const file = path.join(dir, 'huge.png');
    fs.writeFileSync(file, formats[0][1]);
    fs.truncateSync(file, maxOriginalImageBytes + 1);
    await assert.rejects(read(file), refusedWith(/超过 50 MB/));
    fs.writeFileSync(path.join(dir, 'text.png'), Buffer.alloc(maxImageBytes + 1, 'a'));
    await assert.rejects(read(path.join(dir, 'text.png')), refusedWith(/不是 PNG、JPEG、GIF 或 WebP 图片/));
  });
});

test('readImage refuses a PNG over 10 MB that is damaged, saying that it cannot be compressed', async () => {
  await withFiles(async (read, dir) => {
    const big = Buffer.alloc(maxImageBytes + 1);
    formats[0][1].copy(big);
    fs.writeFileSync(path.join(dir, 'broken.png'), big);
    await assert.rejects(read(path.join(dir, 'broken.png')), refusedWith(/无法压缩/));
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
