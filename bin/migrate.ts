import fs from 'node:fs';
import path from 'node:path';
import { configPath, readConfig } from '../machines/client.ts';
import { herdrSettings } from '../runtimes/herdr/herdr.ts';
import { freeze, undo } from '../runtimes/herdr/cutover.ts';
import { cancel, prepare, seal } from '../server/cutover.ts';

function read(file: string) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function local(machine: string) {
  const { runtime, url } = readConfig(configPath());
  if (runtime?.module) throw Error('迁移只支持内置 Herdr');
  return { machine, address: url, env: process.env, session: herdrSettings(runtime?.settings).session };
}
async function run() {
  const [mode, target, ...files] = process.argv.slice(2);
  if (target) {
    if (mode === 'plan' && files.length === 1) {
      const plans = prepare(target);
      fs.mkdirSync(files[0], { mode: 0o700 });
      return plans.map((plan, i) => {
        const file = path.join(files[0], String(i) + '.json');
        fs.writeFileSync(file, JSON.stringify(plan), { flag: 'wx', mode: 0o600, flush: true });
        return { machine: plan.machine, batch: plan.batch, file };
      });
    }
    if (mode === 'freeze' && !files.length) {
      const plan = read(target);
      try {
        return await freeze(local(plan.machine), plan);
      } catch (e) {
        throw Error(plan.machine + ' 冻结失败，' + e.message);
      }
    }
    if (mode === 'cancel' && files.length === 1) return cancel(target, files[0]);
    if (mode === 'undo' && files.length <= 2) {
      const { machine, batch } = read(target);
      try {
        await undo(local(machine), batch, files[0] ? read(files[0]) : undefined, files[1]);
      } catch (e) {
        throw Error(machine + ' 撤销失败，' + e.message);
      }
      return { batch, machine, closed: true };
    }
    if (mode === 'seal') {
      const batch = files[0] === '--batch' ? files.splice(0, 2)[1] : undefined;
      if (!batch && !files.length && prepare(target).length) throw Error('无冻结报告时请用 --batch 指定清单中的批次');
      return seal(target, files.map(read), batch);
    }
    if (mode === 'status' || mode === 'activate') {
      const response = await fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/api/migration', {
        method: mode === 'activate' ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + fs.readFileSync(path.join(target, 'access-key'), 'utf8').trim() },
        body: mode === 'activate' ? JSON.stringify({ batch: files[0] }) : undefined,
      });
      if (!response.ok) throw Error(await response.text());
      return response.json();
    }
  }
  throw Error(
    '用法：node bin/migrate.ts plan <状态目录> <输出目录> | freeze <本机清单> | seal <状态目录> [--batch 批次] [机器报告 ...] | status <状态目录> | activate <状态目录> <批次> | cancel <状态目录> <批次> | undo <本机清单> <撤销凭证> [日志副本]',
  );
}
try {
  console.log(JSON.stringify(await run()));
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
