import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';

// A stand-in for Feishu's open platform on 127.0.0.1, enough for a real channel of @larksuite/channel to connect to it, receive events
// over the long connection and connect again: the token and bot calls, the endpoint that hands out the address of the long connection,
// and the long connection itself. Every other OpenAPI call answers code 0 with empty data, which Bridge's calls after connecting (the
// slash commands, the members of a chat) take as nothing to do.

// A frame of the long connection, as the SDK encodes it (pbbp2.Frame in @larksuiteoapi/node-sdk): method 0 is a control frame (a ping
// or a pong), 1 a data frame (an event, or the client's answer to one); headers say which, and payload carries the JSON.
export type Frame = {
  service: number;
  method: number;
  headers: Record<string, string>;
  payload: Buffer;
};

// The protobuf wire format, only as far as a Frame needs it: varints (wire type 0) and length-delimited fields (wire type 2).
function varint(value: number) {
  const bytes: number[] = [];
  while (value > 0x7f) {
    bytes.push((value & 0x7f) | 0x80);
    value = Math.floor(value / 128);
  }
  bytes.push(value);
  return Buffer.from(bytes);
}
function field(number: number, value: number | Buffer) {
  if (typeof value === 'number') return Buffer.concat([varint(number * 8), varint(value)]);
  return Buffer.concat([varint(number * 8 + 2), varint(value.length), value]);
}
function encodeFrame(frame: Frame) {
  const headers = Object.entries(frame.headers).map(([key, value]) =>
    field(5, Buffer.concat([field(1, Buffer.from(key)), field(2, Buffer.from(value))])),
  );
  return Buffer.concat([
    field(1, 0),
    field(2, 0),
    field(3, frame.service),
    field(4, frame.method),
    ...headers,
    field(8, frame.payload),
  ]);
}
// The fields of a protobuf message, in order, as [number, value].
function* fields(buffer: Buffer): Generator<[number, number | Buffer]> {
  let at = 0;
  const readVarint = () => {
    let value = 0;
    let scale = 1;
    let byte: number;
    do {
      byte = buffer[at++];
      value += (byte & 0x7f) * scale;
      scale *= 128;
    } while (byte & 0x80);
    return value;
  };
  while (at < buffer.length) {
    const key = readVarint();
    if ((key & 7) === 0) {
      yield [key >> 3, readVarint()];
      continue;
    }
    const length = readVarint();
    yield [key >> 3, buffer.subarray(at, at + length)];
    at += length;
  }
}
function decodeFrame(buffer: Buffer): Frame {
  const frame: Frame = { service: 0, method: 0, headers: {}, payload: Buffer.alloc(0) };
  for (const [number, value] of fields(buffer)) {
    if (number === 3) frame.service = value as number;
    if (number === 4) frame.method = value as number;
    if (number === 8) frame.payload = value as Buffer;
    if (number !== 5) continue;
    const header = new Map(fields(value as Buffer));
    frame.headers[String(header.get(1))] = String(header.get(2));
  }
  return frame;
}

// What the endpoint and every pong tell the client: how often it pings and how it connects again, in seconds. These are the SDK's own
// defaults, which Feishu's values are of the order of; ReconnectNonce is the longest random wait before the first attempt to connect
// again.
const clientConfig = { PingInterval: 120, ReconnectCount: -1, ReconnectInterval: 120, ReconnectNonce: 30 };

// One long connection as the fake platform sees it. While it answers, every ping gets a pong; once silent it answers nothing, like a peer
// that has gone away without closing the connection. push sends an event and resolves when the client has answered it, which it does
// once its handlers have taken the event.
export class FakeConnection {
  declare socket: WebSocket;
  declare answering: boolean;
  declare received: Frame[];
  declare waiting: { matches: (frame: Frame) => boolean; resolve: () => void }[];
  constructor(socket: WebSocket) {
    this.socket = socket;
    this.answering = true;
    this.received = [];
    this.waiting = [];
    socket.on('message', (data: Buffer) => this.receive(decodeFrame(data)));
  }
  receive(frame: Frame) {
    this.received.push(frame);
    if (this.answering && frame.headers.type === 'ping') this.send(0, { type: 'pong' }, clientConfig);
    for (const w of this.waiting.filter((x) => x.matches(frame))) {
      this.waiting.splice(this.waiting.indexOf(w), 1);
      w.resolve();
    }
  }
  send(method: number, headers: Record<string, string>, payload: object) {
    const frame = { service: 1, method, headers, payload: Buffer.from(JSON.stringify(payload)) };
    this.socket.send(encodeFrame(frame));
  }
  // Resolves once the client has sent a frame that matches, including one it sent before.
  frame(matches: (frame: Frame) => boolean) {
    if (this.received.some(matches)) return Promise.resolve();
    return new Promise<void>((resolve) => this.waiting.push({ matches, resolve }));
  }
  pinged() {
    return this.frame((f) => f.headers.type === 'ping');
  }
  silence() {
    this.answering = false;
  }
  push(event: object) {
    const id = `frame_${Math.random().toString(36).slice(2)}`;
    const answered = this.frame((f) => f.method === 1 && f.headers.message_id === id);
    this.send(1, { type: 'event', message_id: id, sum: '1', seq: '0', trace_id: id }, event);
    return answered;
  }
}

// The tenant access token that the fake hands out, which a test can look for where it must not be.
export const fakeTenantToken = 't-fake-tenant-token';
export type FakeFeishu = Awaited<ReturnType<typeof fakeFeishu>>;
// refused are the paths of calls that the fake answers with HTTP 500 and an error of Feishu's shape. The fake reads the list on every call,
// so a test that changes it makes Feishu refuse a call for a while. message, when given, gets the content of every message that is sent, and
// returns the error that the fake answers with HTTP 400, or nothing for a message that it takes. hold, when given, is asked at every call,
// whose answer waits for what it returns.
export async function fakeFeishu({
  refused = [],
  message,
  hold = () => {},
}: {
  refused?: string[];
  message?: (content: string) => { code: number; msg: string } | undefined;
  hold?: (method: string, url: string) => Promise<void> | void;
} = {}) {
  let sent = 0;
  const connections: FakeConnection[] = [];
  const waiting: { index: number; resolve: (c: FakeConnection) => void }[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      const url = req.url || '';
      await hold(req.method || '', url);
      res.setHeader('content-type', 'application/json');
      if (refused.some((path) => url.startsWith(path))) {
        res.statusCode = 500;
        res.end(JSON.stringify({ code: 99991400, msg: 'refused by the fake' }));
        return;
      }
      if (message && req.method === 'POST' && url.startsWith('/open-apis/im/v1/messages')) {
        const error = message(JSON.parse(body).content);
        if (error) res.statusCode = 400;
        res.end(JSON.stringify(error ?? { code: 0, data: { message_id: `om_sent_${++sent}` } }));
        return;
      }
      res.end(JSON.stringify(answer(url)));
    });
  });
  const answer = (url: string) => {
    if (url.startsWith('/open-apis/auth/v3/tenant_access_token/internal'))
      return { code: 0, tenant_access_token: fakeTenantToken, expire: 7200 };
    if (url.startsWith('/open-apis/bot/v3/info')) return { code: 0, bot: { open_id: 'ou_bot', app_name: 'bot' } };
    if (url.startsWith('/callback/ws/endpoint')) {
      const { port } = server.address() as AddressInfo;
      return {
        code: 0,
        data: { URL: `ws://127.0.0.1:${port}/ws?device_id=d1&service_id=1`, ClientConfig: clientConfig },
      };
    }
    return { code: 0, data: {} };
  };
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (socket) => {
    const c = new FakeConnection(socket);
    connections.push(c);
    for (const w of waiting.filter((x) => x.index < connections.length)) {
      waiting.splice(waiting.indexOf(w), 1);
      w.resolve(connections[w.index]);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    connections,
    // Resolves to the index-th long connection a client has made, counting from 0, once it is made.
    connection(index: number) {
      if (connections[index]) return Promise.resolve(connections[index]);
      return new Promise<FakeConnection>((resolve) => waiting.push({ index, resolve }));
    },
    async close() {
      for (const socket of wss.clients) socket.terminate();
      await new Promise((resolve) => wss.close(resolve));
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// The event of message messageId, a text of the owner ownerId in their direct chat chatId with the app, as Feishu pushes it
// (im.message.receive_v1, schema 2.0). createdAt is when the message was sent, in milliseconds; a retry of the event carries the time of
// the message, not of the retry.
export function messageEvent(
  messageId: string,
  { chatId, ownerId, createdAt = Date.now() }: { chatId: string; ownerId: string; createdAt?: number },
) {
  return {
    schema: '2.0',
    header: {
      event_id: `ev_${messageId}`,
      event_type: 'im.message.receive_v1',
      create_time: String(createdAt),
      token: '',
      app_id: 'cli_0123456789abcdef',
      tenant_key: 'tenant',
    },
    event: {
      sender: { sender_id: { open_id: ownerId }, sender_type: 'user', tenant_key: 'tenant' },
      message: {
        message_id: messageId,
        chat_id: chatId,
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: 'hello' }),
        create_time: String(createdAt),
      },
    },
  };
}
