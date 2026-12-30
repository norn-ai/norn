import http from 'node:http';
import type { Duplex } from 'node:stream';

// Makes the sockets for the long connections of one channel, until signal aborts. Then it destroys those that are open, so that no message
// is acknowledged on them any more, and makes no others. Closing the channel alone does not ensure that: whatever the SDK began before, such
// as a handshake or a check of the connection, goes on and can end with a new connection that nobody closes. Feishu would send it a share
// of the messages, which would be acknowledged there and handled by no one.
export class LongConnectionAgent extends http.Agent {
  // Node refuses a request whose protocol is not the one its agent names. This agent serves both ws and wss, so it names none.
  readonly protocol = undefined;
  private readonly signal: AbortSignal;
  constructor(signal: AbortSignal) {
    super();
    this.signal = signal;
  }
  override createConnection(
    options: http.ClientRequestArgs,
    callback: (error: Error | null, socket: Duplex) => void,
  ): Duplex | undefined {
    if (this.signal.aborted) {
      callback(Error('连接已停止'), undefined!);
      return;
    }
    // The WebSocket library names the function that makes the plain or the encrypted socket which the address asks for.
    const socket = options.createConnection!(options, callback)!;
    const destroy = () => socket.destroy();
    this.signal.addEventListener('abort', destroy, { once: true });
    socket.once('close', () => this.signal.removeEventListener('abort', destroy));
    return socket;
  }
}
