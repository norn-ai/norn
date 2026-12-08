import test from 'node:test';
import { WebSocketServer } from 'ws';
import type { WebSocket as WsSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { link } from './link.ts';
import { assert, dial, type Json, type Thrown } from '../testing/fixtures.ts';
// What the test of link makes up: methods of any params and results, which it calls with or without params.
type Made = { [method: string]: { params: any; result: Json } };
type Caller = { call: (method: string, params?: object, options?: { timeoutMs?: number }) => Promise<Json> };
test('a link carries requests both ways on one WebSocket: answers find their request by id in any order, errors keep their code, a method outside the set is refused, frames that are not JSON are ignored, and a request fails after its timeout or once the connection closes', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  const accepted = new Promise<WsSocket>((r) => wss.once('connection', r)),
    client = await dial(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`),
    server = await accepted;
  try {
    let release!: (value?: unknown) => void;
    const gate = new Promise((r) => {
      release = r;
    });
    // The test makes up the methods of both sides, and calls them with or without params, also ones that the other side lacks.
    const control = link<Made, Made>(server, { echo: (params) => ({ echo: params }) }) as Caller;
    const machine = link<Made, Made>(client, {
      wait: async () => {
        await gate;
        return { waited: true };
      },
      double: ({ n }) => ({ n: n * 2 }),
      fail: () => {
        throw Object.assign(Error('不行'), { code: 'nope' });
      },
      hang: () => new Promise(() => {}),
    }) as Caller;
    // The first request is answered after the second; each answer still goes to its own request.
    const first = control.call('wait'),
      second = control.call('double', { n: 2 });
    assert.deepEqual(await second, { n: 4 });
    release();
    assert.deepEqual(await first, { waited: true });
    // Frames that are not JSON, and answers to no request, are ignored.
    client.send('not json');
    server.send('{"id":99,"result":1}');
    // Each side numbers its own requests: the client's first one has the id of the control plane's first one.
    assert.deepEqual(await machine.call('echo', { x: 1 }), { echo: { x: 1 } });
    await assert.rejects(control.call('fail'), (e: Thrown) => e.message === '不行' && e.code === 'nope');
    for (const method of ['run', 'constructor', '__proto__', 'toString'])
      await assert.rejects(
        control.call(method, { argv: ['rm', '-rf', '/'] }),
        (e: Thrown) => e.code === 'unknown_method' && e.message === '不支持的操作：' + method,
        method,
      );
    await assert.rejects(
      control.call('hang', {}, { timeoutMs: 50 }),
      (e: Thrown) => e.timedOut === true && e.message === '请求超时：hang',
    );
    const pending = control.call('hang');
    client.close();
    const disconnected = (e: Thrown) => e.message === '连接已断开' && e.code === 'disconnected';
    await assert.rejects(pending, disconnected);
    await assert.rejects(control.call('double', { n: 1 }), disconnected);
    await assert.rejects(machine.call('echo'), disconnected);
  } finally {
    client.close();
    wss.close();
  }
});
