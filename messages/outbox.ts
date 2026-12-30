import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Sent } from '../capabilities/owner-channel.ts';
import type { Body } from '../feishu/outbound-cards.ts';
import type { Place, Somebody } from '../feishu/owner-messages.ts';
// The images and files of drafts that go out as the owner (see Messages), kept in a directory of the control plane's state from the moment
// the agent drafts them until the draft is sent or not sent, when they are removed. The agent's machine reads them when the draft is made,
// so that the card shows what really goes out; the client of the owner's machine gets them only when the owner clicks 发送. Next to them is
// what of each send already went out (see Progress): the owner channel sends a file again on every request, so a retry after a partial failure has to
// skip what went out. The progress of a draft that was not sent to its end stays, so that its card says at any time what went out.
// Everything here is 0600 in a 0700 directory.

// What of the send under one delivery key already went out: the text, once sent, and whether it went out behind the agent prefix, and the message id of each image or file by its id
// (null for a file whose message the owner channel did not name); and unanswered, the message that may have gone out besides. route is the
// way that the draft goes out, which is recorded before anything of it does (see boundRoute for how long it holds); choosing while it is
// being chosen, when surely nothing went out. The ids of the messages are those of the way that they went out. A record without a route is
// from a version that knew only the owner channel.
export type Progress = {
  route?: Route | 'choosing';
  text?: Sent;
  prefixed?: boolean;
  attachments: Record<string, string | null>;
  unanswered?: Unanswered;
};
// The way of a draft. Through the owner channel, reason is why it was not by Feishu's own API, when the owner has to know. By Feishu's API,
// it is all that sending the draft takes besides its text: the id of the app and its name, the account that it is sent as, the place, the
// people whom the text mentions and the person whom a reply answers and has to mention besides, all with their open_id, and the key of each
// uploaded attachment by its id. There is no credential in it.
export type Route =
  | { by: 'channel'; reason?: string }
  | {
      by: 'official';
      app: string;
      appName: string;
      account: Somebody;
      place: Place;
      people: Somebody[];
      answered?: Somebody;
      keys: Record<string, string>;
    };
// The way that a draft goes on when it is sent again, by the progress of its send; nothing when the way is to be chosen. Once something went
// out by Feishu's API, or may have, the rest and every repetition go the same way: the other way knows nothing of what went out, and would
// send it again. Until then a login that ended must not hold the draft up. The owner channel stays the way in any case.
export function boundRoute({ route, text, unanswered }: Progress, { unansweredBefore }: Body): Route | undefined {
  if (typeof route === 'object' && (route.by === 'channel' || text || unanswered)) return route;
  // A version that knew only the owner channel began it, or the owner changed a text that the channel may have sent, which they cannot do with
  // one that Feishu may have sent (see Messages.editable).
  return text || unanswered || unansweredBefore ? { by: 'channel' } : undefined;
}
// Whether the text goes out behind the agent prefix when the draft is sent again, by the progress of its send; nothing when that is still to be
// decided. A text that may have gone out is asked for again as it was, since it goes under the same id, by which the owner channel tells a
// repetition from another message. A version that did not keep how it asked for the text did so behind the prefix, which was on by default,
// unless it asked Feishu.
export function boundPrefix({ route, text, unanswered, prefixed }: Progress): boolean | undefined {
  if (text) return Boolean(prefixed);
  if (unanswered) return unanswered.prefixed ?? !(typeof route === 'object' && route.by === 'official');
  return undefined;
}
// The message id (the delivery key for the text, else the id of the attachment) that was asked to be sent without an answer:
// it may have gone out. reason is why none came, and is missing when a stop of Bridge cut the send. later is why a later try to send it did
// not go out, which says nothing about this one. at is when it was first asked for, for a way that sends one message for an id only for
// some time after that (see Way in owner-sink.ts). prefixed says of the text whether it was asked for behind the agent prefix.
export type Unanswered = { id: string; reason?: string; later?: string; at?: number; prefixed?: boolean };
// The first line of a record of which something went out by Feishu's API, or may have; the JSON follows it. A version that knows only the
// owner channel would send the rest through it, or all of it again, and it stops when it cannot read a record. While surely nothing went
// out, the record is plain JSON, and such a version can send the draft.
const officialRecord = 'norn-official-send-1\n';
const written = (p: Progress) => {
  const begun = typeof p.route === 'object' && p.route.by === 'official' && (p.text || p.unanswered);
  return (begun ? officialRecord : '') + JSON.stringify(p);
};
function read(record: string): Progress {
  if (record.startsWith(officialRecord)) return JSON.parse(record.slice(officialRecord.length));
  const { route, ...rest }: Progress = JSON.parse(record);
  // Such a version keeps a route that it does not know as it goes on with the draft, and what went out then went through the owner channel.
  const overtaken = (rest.text || rest.unanswered) && !(typeof route === 'object' && route.by === 'channel');
  return { ...rest, ...(route && !overtaken && { route }) };
}
// Ids are UUIDs that Bridge made, so no id can name a path outside the directory.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const checked = (id: string) => {
  if (!uuid.test(id)) throw Error('附件 ID 无效：' + id);
  return id;
};
// The outbox in directory dir, which it creates.
export class Outbox {
  declare dir: string;
  constructor(dir: string) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // Keeps bytes under a new id and returns the id.
  put(bytes: Uint8Array): string {
    const id = randomUUID();
    fs.writeFileSync(path.join(this.dir, id), bytes, { mode: 0o600, flag: 'wx' });
    return id;
  }
  // The bytes kept under id; throws when they are gone.
  read(id: string): Buffer {
    try {
      return fs.readFileSync(path.join(this.dir, checked(id)));
    } catch (e) {
      throw e?.code === 'ENOENT' ? Error('附件的内容已经不在 Bridge 上了，请 Agent 重新起草') : e;
    }
  }
  // What of the send under key already went out; nothing when it has not started. A record that cannot be read throws: sending without it
  // could send again what went out.
  progress(key: string): Progress {
    try {
      return read(fs.readFileSync(path.join(this.dir, checked(key) + '.json'), 'utf8'));
    } catch (e) {
      if (e?.code === 'ENOENT') return { attachments: {} };
      throw Error(`这条消息的发送记录读不出来（${key}.json），不能确定已经发出了哪些`, { cause: e });
    }
  }
  // Records progress p of the send under key; the file is replaced in one rename, so a crash leaves the old record or the new one.
  record(key: string, p: Progress) {
    const file = path.join(this.dir, checked(key) + '.json'),
      temporary = file + '.' + randomUUID();
    fs.writeFileSync(temporary, written(p), { mode: 0o600 });
    fs.renameSync(temporary, file);
  }
  // Removes the bytes of ids and the progress of keys; what is gone already is fine.
  remove(ids: string[], keys: string[] = []) {
    for (const name of [...ids.map(checked), ...keys.map((k) => checked(k) + '.json')])
      fs.rmSync(path.join(this.dir, name), { force: true });
  }
}
