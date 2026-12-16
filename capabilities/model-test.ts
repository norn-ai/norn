import test from 'node:test';
import http from 'node:http';
import { modelFrom } from './model.ts';
import type { AddressInfo } from 'node:net';
import { assert } from '../testing/fixtures.ts';
test('the model service is one chat completion call with the key as a bearer token and minimal reasoning, whose first choice is the answer; a missing configuration, a refusal, a silent server, an answer without text and an unreachable server reject without the key in the message', async () => {
  const seen: { url?: string; auth?: string; body?: unknown }[] = [];
  let respond: (res: http.ServerResponse) => void = (res) => {
    res.end(
      JSON.stringify({ choices: [{ message: { content: '  BRANCH=feat/x\n', reasoning_content: 'thinking' } }] }),
    );
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      respond(res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`;
  const key = 'sk-secret-key',
    env = (extra: Record<string, string> = {}) => ({
      BRIDGE_MODEL_BASE_URL: base,
      BRIDGE_MODEL_API_KEY: key,
      BRIDGE_MODEL_NAME: 'auto',
      ...extra,
    });
  const failure = async (ask: ReturnType<typeof modelFrom>) => {
    try {
      await ask('p');
    } catch (e) {
      return e.message as string;
    }
    throw Error('did not reject');
  };
  try {
    assert.equal(await modelFrom(env())('hello'), 'BRANCH=feat/x');
    assert.deepEqual(seen, [
      {
        url: '/v1/chat/completions',
        auth: 'Bearer ' + key,
        body: { model: 'auto', reasoning_effort: 'minimal', messages: [{ role: 'user', content: 'hello' }] },
      },
    ]);
    // The reasoning effort is minimal unless BRIDGE_MODEL_REASONING_EFFORT names another, and left out when it is set empty, for a model
    // that takes no such parameter.
    await modelFrom(env({ BRIDGE_MODEL_REASONING_EFFORT: 'low' }))('hello');
    await modelFrom(env({ BRIDGE_MODEL_REASONING_EFFORT: '' }))('hello');
    assert.deepEqual(
      seen.splice(1).map((x) => x.body),
      [
        { model: 'auto', reasoning_effort: 'low', messages: [{ role: 'user', content: 'hello' }] },
        { model: 'auto', messages: [{ role: 'user', content: 'hello' }] },
      ],
    );
    // Any one of the three settings missing, or empty, means no model.
    for (const name of ['BRIDGE_MODEL_BASE_URL', 'BRIDGE_MODEL_API_KEY', 'BRIDGE_MODEL_NAME'])
      assert.match(await failure(modelFrom(env({ [name]: ' ' }))), new RegExp('没有配置模型服务.*' + name));
    assert.equal(seen.length, 1);
    // A refusal says the status and what the server said, with the key taken out should the server repeat it.
    respond = (res) => {
      res.statusCode = 401;
      res.end(`bad key ${key}`);
    };
    const refused = await failure(modelFrom(env()));
    assert.match(refused, /HTTP 401/);
    assert.match(refused, /bad key/);
    assert.ok(!refused.includes(key));
    // Answers without text.
    for (const body of [
      '{"choices":[]}',
      '{"choices":[{"message":{"content":"  "}}]}',
      '{"choices":[{"message":{"reasoning_content":"x"}}]}',
      'not json',
    ]) {
      respond = (res) => {
        res.end(body);
      };
      assert.match(await failure(modelFrom(env())), /没有返回可用的文字/, body);
    }
    // A server that does not answer in time.
    respond = () => {};
    assert.match(await failure(modelFrom(env(), { timeoutMs: 50 })), /模型服务 0\.05 秒内没有返回/);
    // A server that is not there.
    const dead = await new Promise<string>((r) => {
      const s = http.createServer().listen(0, '127.0.0.1', () => {
        const u = `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`;
        s.close(() => r(u));
      });
    });
    const down = await failure(modelFrom(env({ BRIDGE_MODEL_BASE_URL: dead })));
    assert.match(down, /无法连接模型服务/);
    assert.ok(!down.includes(key));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
