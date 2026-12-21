// A fake of the JSON API of a Herdr server, for the tests of the relay (relay-test.ts, machines/client-test.ts and
// machines/agent-network-test.ts): a Unix socket that speaks one JSON
// object per line, as Herdr's server does (see "Relay protocol" in docs/next/website/src/content/docs/socket-api.mdx). The first request
// on a connection decides what it is. server.relay.register makes it the connection of the relay, answered with what register(machine)
// gives, ok by default; after that, what the test sends goes to the relay, and each line the relay writes is kept in replies. Any other
// request is kept in requests and answered once by answer(request): an object is the response, written with the request's id, a string
// is written as the line itself, and null closes the connection without an answer.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

// JSON as the tests read it.
type Json = any;
type Options = {
  register?: (machine: string) => { error: { code: string; message: string } } | null;
  answer?: (request: Json, connection: net.Socket) => Json | Promise<Json>;
};
export type FakeHerdr = Awaited<ReturnType<typeof fakeHerdrApi>>;

// Calls onLine with each line that arrives on connection.
function readLines(connection: net.Socket, onLine: (line: string) => void) {
  let received = '';
  connection.setEncoding('utf8');
  connection.on('data', (chunk: string) => {
    received += chunk;
    let end = received.indexOf('\n');
    while (end >= 0) {
      const line = received.slice(0, end);
      received = received.slice(end + 1);
      onLine(line);
      end = received.indexOf('\n');
    }
  });
}

// Listens on socket, creating its directory, and resolves once it does.
export async function fakeHerdrApi(socket: string, options: Options = {}) {
  const register = options.register ?? (() => null);
  const answer = options.answer ?? (() => ({ result: { type: 'ok' } }));
  const fake = {
    socket,
    // The machine names of the registrations, in order, also those that were refused.
    registrations: [] as string[],
    requests: [] as Json[],
    replies: [] as Json[],
    relay: null as net.Socket | null,
    // Writes a message of Herdr's relay protocol to the relay that is registered now.
    send(message: object) {
      if (!fake.relay) throw Error('no relay is registered');
      fake.relay.write(JSON.stringify(message) + '\n');
    },
    // Ends the connection of the relay, as a live handoff of Herdr does.
    dropRelay() {
      fake.relay?.destroy();
      fake.relay = null;
    },
    close() {
      fake.dropRelay();
      for (const connection of connections) connection.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  const connections = new Set<net.Socket>();
  const server = net.createServer((connection) => {
    connections.add(connection);
    connection.on('close', () => {
      connections.delete(connection);
      if (fake.relay === connection) fake.relay = null;
    });
    connection.on('error', () => {});
    let first = true;
    readLines(connection, async (line) => {
      if (!first) {
        if (connection === fake.relay) fake.replies.push(JSON.parse(line));
        return;
      }
      first = false;
      const request = JSON.parse(line);
      if (request.method === 'server.relay.register') {
        const machine = request.params.machine;
        fake.registrations.push(machine);
        const refusal = fake.relay ? alreadyRegistered(machine) : register(machine);
        connection.write(JSON.stringify({ id: request.id, ...(refusal ?? { result: { type: 'ok' } }) }) + '\n');
        if (refusal) connection.end();
        else fake.relay = connection;
        return;
      }
      fake.requests.push(request);
      const response = await answer(request, connection);
      if (response === null) connection.destroy();
      else if (typeof response === 'string') connection.write(response + '\n');
      else connection.write(JSON.stringify({ id: request.id, ...response }) + '\n');
    });
  });
  fs.mkdirSync(path.dirname(socket), { recursive: true });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return fake;
}
const alreadyRegistered = (machine: string) => ({
  error: { code: 'relay_already_registered', message: `a relay for machine ${machine} is already registered` },
});
