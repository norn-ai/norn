import test from 'node:test';
import { attachmentsOf, promptOf, fileName, titleOf, limits } from './attachments.ts';
import { assert, imageOf, inbound, type Received, sticker } from '../testing/fixtures.ts';
const imageMessage = { ...inbound, messageId: 'om_image', ...imageOf('img_1') },
  stickerMessage = { ...inbound, messageId: 'om_sticker', ...sticker };
test('the images and files of a message are numbered per kind and named in its prompt where they were: by absolute path, a file also by its name, or as failed; a path never ends a fragment that Claude Code would take as a pasted image', () => {
  const post: Received = {
    messageId: 'om_1',
    rawContentType: 'post',
    content:
      '看看这个报错 \n![image](img_b)\n还有![image](img_c)\n<file key="file_m"/>\n<file key="file_g" name="日志 &quot;1&quot;.txt"/>',
    resources: [
      { type: 'image', fileKey: 'img_b' },
      { type: 'image', fileKey: 'img_c' },
      { type: 'file', fileKey: 'file_m' },
      { type: 'file', fileKey: 'file_g', fileName: '日志 "1"\n.txt' },
    ],
  };
  const list = attachmentsOf(post);
  assert.deepEqual(
    list.map((x) => [x.type, x.fileKey, x.index, x.n]),
    [
      ['image', 'img_b', 1, 1],
      ['image', 'img_c', 2, 2],
      ['file', 'file_m', 3, 1],
      ['file', 'file_g', 4, 2],
    ],
  );
  const dir = '/srv/my app/.herdr-bridge/t';
  Object.assign(list[0], { path: dir + '/om_1-1.png' });
  Object.assign(list[1], { reason: '下载失败' });
  Object.assign(list[2], { path: dir + '/om_1-3.mp4' });
  Object.assign(list[3], { path: dir + '/om_1-4.txt' });
  const prompt = promptOf(post, list);
  assert.equal(
    prompt,
    `看看这个报错 \n[图片 1：${dir}/om_1-1.png]\n还有[图片 2：下载失败]\n[文件 1：未命名文件，${dir}/om_1-3.mp4]\n[文件 2：日志 "1" .txt，${dir}/om_1-4.txt]`,
  );
  // Claude Code splits pasted text on newlines and before a / that follows a space, and attaches a fragment that ends in an image extension.
  for (const fragment of prompt.split('\n').flatMap((l) => l.split(/ (?=\/)/)))
    assert.doesNotMatch(fragment, /\.(png|jpe?g|gif|webp)$/i, fragment);
  const file: Received = {
    messageId: 'om_2',
    rawContentType: 'file',
    content: '<file key="file_f" name="报告 v2.pdf"/>',
    resources: [{ type: 'file', fileKey: 'file_f', fileName: '报告 v2.pdf' }],
  };
  const [x] = attachmentsOf(file);
  assert.equal(promptOf(file, [{ ...x, path: '/srv/a/om_2-1.pdf' }]), '[文件 1：报告 v2.pdf，/srv/a/om_2-1.pdf]');
  assert.equal(promptOf(file, [{ ...x, reason: '超过 30 MB' }]), '[文件 1：下载失败]');
  assert.equal(
    promptOf(imageMessage, [{ ...attachmentsOf(imageMessage)[0], path: '/srv/a/om_image-1.jpg' }]),
    '[图片 1：/srv/a/om_image-1.jpg]',
  );
  // Text that only looks like the markup of a resource stays as it is; a resource whose markup is missing is named at the end.
  const text = { rawContentType: 'text', content: ' ![image](img_x) <file key="k"/> ', resources: [] };
  assert.deepEqual(attachmentsOf(text), []);
  assert.equal(promptOf(text, []), '![image](img_x) <file key="k"/>');
  const lost: Received = { rawContentType: 'post', content: '看图', resources: [{ type: 'image', fileKey: 'img_z' }] };
  assert.equal(promptOf(lost, [{ ...attachmentsOf(lost)[0], path: '/a/om-1.png' }]), '看图\n[图片 1：/a/om-1.png]');
  // Only images and files count.
  assert.deepEqual(attachmentsOf(stickerMessage), []);
});
test('an attachment is written as <message id>-<position>.<extension>: an image takes the extension of its content type, a file that of its name, else of its content type; a topic title leaves attachments out', () => {
  const image = { type: 'image' as const, index: 1 },
    file = { type: 'file' as const, index: 2 };
  for (const [type, name] of [
    ['image/png', 'om_1-1.png'],
    ['image/jpeg', 'om_1-1.jpg'],
    ['image/gif', 'om_1-1.gif'],
    ['image/webp', 'om_1-1.webp'],
    ['', 'om_1-1.jpg'],
    ['application/octet-stream', 'om_1-1.jpg'],
  ])
    assert.equal(fileName('om_1', image, type), name, type);
  for (const [x, type, name] of [
    [{ fileName: 'main.PY' }, 'application/octet-stream', 'om_1-2.py'],
    [{ fileName: 'a.tar.gz' }, '', 'om_1-2.gz'],
    [{ fileName: '说明' }, 'application/pdf', 'om_1-2.pdf'],
    [{ fileName: 'x.p y' }, 'text/plain', 'om_1-2.txt'],
    [{}, 'video/mp4', 'om_1-2.mp4'],
    [{ fileName: '.env' }, '', 'om_1-2.env'],
    [{}, '', 'om_1-2.bin'],
    [{ fileName: 'a.' + 'x'.repeat(17) }, '', 'om_1-2.bin'],
  ] satisfies [{ fileName?: string }, string, string][])
    assert.equal(fileName('om_1', { ...file, ...x }, type), name, JSON.stringify(x));
  assert.equal(fileName('om_../x y', image, 'image/png'), 'om____x_y-1.png');
  assert.equal(
    titleOf({
      rawContentType: 'post',
      content: '看看这个报错 \n![image](img_b)\n还有<file key="f" name="a.txt"/>',
      resources: [
        { type: 'image', fileKey: 'img_b' },
        { type: 'file', fileKey: 'f', fileName: 'a.txt' },
      ],
    } as Received),
    '看看这个报错 还有',
  );
  assert.equal(titleOf(imageMessage), '图片');
  assert.equal(
    titleOf({
      rawContentType: 'file',
      content: '<file key="f" name="a.txt"/>',
      resources: [{ type: 'file', fileKey: 'f', fileName: 'a.txt' }],
    } as Received),
    '文件',
  );
  assert.equal(
    titleOf({
      rawContentType: 'text',
      content: ' ![image](x)  文字\n很长' + '长'.repeat(30),
      resources: [],
    } as Received),
    '![image](x) 文字 很长' + '长'.repeat(7),
  );
  assert.deepEqual(limits, { image: 10 * 1024 * 1024, file: 30 * 1024 * 1024 });
});

test('topic titles prefer the surrounding text and link labels, even after long URLs', () => {
  const link = 'https://docs.example.org/manual/intro?view=full#top';
  assert.equal(titleOf({ content: link + '\n读一下 ' + link + ' 和 [指南](https://example.org)' }), '读一下 和 指南');
  assert.equal(titleOf({ content: link + '，帮忙检查' }), '帮忙检查');
  assert.equal(
    titleOf({ ...imageMessage, content: imageMessage.content + ' ' + link + ' ' + '💡'.repeat(25) }),
    '💡'.repeat(24),
  );
});
test('a link alone names its host and last path component without credentials, query or fragment', () => {
  const link = 'https://user:pass@docs.example.org/manual/%E6%8C%87%E5%8D%97/?view=full#top';
  for (const content of [link, '[' + link + '](' + link + ')', '<' + link + '> https://example.com'])
    assert.equal(titleOf({ content }), 'docs.example.org/指南');
  assert.equal(titleOf({ content: 'HTTP://EXAMPLE.ORG/?q=x' }), 'example.org');
});
