import fs from 'node:fs';
import { configPath, readConfig } from '../machines/client.ts';
import { herdrSettings } from '../runtimes/herdr/herdr.ts';
import { probe } from '../runtimes/herdr/preflight.ts';

// Neither entry point starts a client or a server. Keep the SQLite checks off
// the machine path and keep release --check independent of local settings.
const [mode, target, ...files] = process.argv.slice(2);
try {
  if (mode === 'machine' && target && !files.length) {
    const { runtime } = readConfig(configPath());
    if (runtime?.module) throw Error('自定义运行时不能使用 Herdr 预检');
    const { session } = herdrSettings(runtime?.settings);
    const report = await probe(target, session, process.env);
    console.log(JSON.stringify(report));
    process.exitCode = report.status !== 'ready' ? 1 : report.hasUnverified ? 3 : 0;
  } else if (mode === 'control' && target) {
    const { checkSnapshot } = await import('../server/preflight.ts');
    const result = checkSnapshot(
      target,
      files.map((file) => JSON.parse(fs.readFileSync(file, 'utf8'))),
    );
    console.log(JSON.stringify(result));
    process.exitCode = !result.allowed ? 1 : result.hasUnverified ? 3 : 0;
  } else {
    console.error('用法：node bin/preflight.ts machine <机器 ID> | control <冻结的状态目录> [机器报告文件 ...]');
    process.exitCode = 2;
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
