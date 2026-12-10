import fs from 'node:fs';
import path from 'node:path';
import { layout } from './launcher.mts';
import { replaceFile, shellQuoted } from '../machines/machine-tools.ts';
import type { Installation } from './release.ts';
// The norn command of an installed machine (see docs/setup.md): a script at ~/.local/bin/norn that runs bin/norn.ts of the release that
// current names, with the Node.js of the client. The client writes it at each start, so that a new machine has the command without a step
// by hand, and the script follows Node.js to a new path once the client restarts on it. Node's built-in modules only, like the client.

// The line that marks the script as the client's: the client writes over a file at that path only when it has this line, and leaves a file
// without it to whoever wrote it. The scripts that earlier clients wrote, and those that the owner marked by hand, carry this line, so it
// must never change: a client with another line would stop keeping them.
const marker = '# 由 norn 客户端生成和维护，改动会被覆盖；要自己维护这个文件，删掉这一行。';

// The script for the installation at root, run with the Node.js at node. It names current rather than a release, so that it stays right
// when the machine switches to another release, and rolling back to a release that does not keep the script leaves one that still works.
const script = (root: string, node: string) =>
  [
    '#!/bin/sh',
    marker,
    `exec ${shellQuoted(node)} ${shellQuoted(path.join(layout(root).current, 'bin', 'norn.ts'))} "$@"`,
    '',
  ].join('\n');

// The text of file, or null when there is nothing at that path. Any other failure to read it is thrown: a file that cannot be read may still
// be someone else's, and must not be taken for a missing one and written over.
function readIfThere(file: string) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

// Keeps ~/.local/bin/norn under home the script of the installation that the client runs from (installed), with the Node.js at node. A
// missing script is written, creating ~/.local/bin, and so is one with the marker and other content: through a temporary file and a rename,
// mode 0755, so that an agent never runs half a script. A file without the marker stays as it is, and one line says so. A client from a
// checkout (installed null) has no installation for the script to run, and writes nothing. It never throws: a client that cannot keep the
// script still runs, and logs why.
export function keepNornWrapper(
  installed: Installation | null,
  { home, node, log }: { home: string; node: string; log: (s: string) => void },
) {
  if (!installed) return;
  const file = path.join(home, '.local', 'bin', 'norn'),
    text = script(installed.root, node);
  try {
    const found = readIfThere(file);
    if (found === text) return;
    if (found !== null && !found.split('\n').includes(marker)) {
      log(`${file} 没有 norn 客户端的标记行，是另外写的，客户端不改它`);
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    replaceFile(file, text, 0o755);
    log(`已写好 norn 命令的包装脚本 ${file}`);
  } catch (e) {
    log(`没能写好 norn 命令的包装脚本 ${file}：${e.message}`);
  }
}
