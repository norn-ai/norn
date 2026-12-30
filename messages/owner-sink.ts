import type { DocGrant, Sent } from '../capabilities/owner-channel.ts';
import type { Address, Attachment, Body, DocRole, Receipt } from '../feishu/outbound-cards.ts';
import type { Sink } from '../tasks/task-types.ts';
import { channelWay, type ChannelDeps } from './channel-way.ts';
import { officialWay, type OfficialDeps } from './official-way.ts';
import { nextMessage, notBegun, notOut, refusedBefore } from './send-words.ts';
import { boundPrefix, boundRoute, type Outbox, type Progress, type Route } from './outbox.ts';
import type { Origin, Routes } from './routes.ts';

// The sink of the task core that sends what an agent drafted as the owner (see Messages). A draft is a text and the images and files that
// follow it, each a message of its own, and this module keeps track of which of them went out, so that a retry sends only the rest. How a
// message goes out is the affair of the way of the draft: through the owner channel, or by Feishu's own API (see routes.ts).

// What goes out for a delivery: key is the id under which its text is sent once.
export type Outgoing = { key: string; to: Address; body: Body };
// A way to send the messages of one draft.
export type Way = {
  // Does what has to be done before what is left of the draft, and rejects with the reason when none of it can be done now. sends says that
  // messages are left, and not only the docs to open.
  ready(sends: boolean): Promise<void>;
  // Sends the text, behind the agent prefix when prefixed, or attachment a after it, where text is what the text became. Asking again for
  // a message that may have gone out sends it under the same id.
  text(prefixed: boolean): Promise<Sent>;
  attachment(a: Attachment, text: Sent): Promise<string | null>;
  // Why a send failed, and whether it may have gone out all the same.
  failure(e: unknown): string;
  unsure(e: unknown): boolean;
  // Gives the chat the role on the docs of the sent text. That it could not does not undo the send, so it says so instead of rejecting.
  openDocs(text: Sent, role: DocRole): Promise<{ docs: DocGrant[]; docsError?: string }>;
  // Whether the agent prefix belongs on this way.
  takesPrefix: boolean;
  // Whether an id counts only for some time after the first request, so that asking later can send the message twice.
  forgets: boolean;
  // What the receipt says of the ids of what went out and of the way.
  receipt(text: Sent, attachments: (string | null)[] | undefined): Receipt;
};

type Deps = {
  outbox: Outbox;
  // Whether what goes out through the owner channel starts with the agent prefix, as the owner has it switched now.
  agentPrefix: () => boolean;
  routes: Pick<Routes, 'expected' | 'prepare'>;
  originOf: (delivery: string) => Origin;
  now: () => number;
  channel: ChannelDeps;
  official: OfficialDeps;
};

export function ownerSink({ outbox, agentPrefix, routes, originOf, now, channel, official }: Deps): Sink {
  // The way of a draft, which is chosen before anything of it goes out. Rejects with why when the owner confirmed it for Feishu's own API and it
  // cannot go out by it.
  const routeOf = async (progress: Progress, { key, to, body }: Outgoing, delivery: string): Promise<Route> => {
    const bound = boundRoute(progress, body);
    if (bound) return bound;
    const draft = { ...originOf(delivery), to, body };
    // The owner confirmed the draft for the login of this moment, so this comes before anything is waited for.
    const expected = routes.expected(draft);
    if (expected.by === 'channel') return expected;
    // From here to the first request a stop of Bridge leaves a record that says that nothing went out.
    outbox.record(key, { ...progress, route: 'choosing' });
    return routes.prepare(draft, expected);
  };
  return {
    async send(to, body, key, delivery) {
      // The owner confirmed the draft as it looked at this moment, so this comes before anything is waited for, like the way (see routeOf).
      const prefixOn = agentPrefix();
      const outgoing = { key, to: to as Address, body: body as Body };
      const { attachments = [], docAccess } = outgoing.body;
      const progress = outbox.progress(key);
      // Records that the draft goes through the channel when it is sent again, for reason: Feishu's API cannot send it, or refused to, and would
      // most likely do so again. The owner confirmed it for that way, so it waits for them to see the other one and to send it again.
      const leaveOfficial = (reason: string) => {
        progress.route = { by: 'channel', reason };
        outbox.record(key, progress);
      };
      let route: Route;
      try {
        route = await routeOf(progress, outgoing, delivery);
      } catch (e) {
        leaveOfficial(e.message);
        throw e;
      }
      progress.route = route;
      outbox.record(key, progress);
      const surelyUnsent = () => !progress.text && !progress.unanswered;
      const way =
        route.by === 'official'
          ? officialWay({ ...official, channel }, route, outgoing)
          : channelWay({ ...channel, outbox }, route, outgoing);
      const left = nextMessage(outgoing, progress);
      if (left || docAccess) {
        try {
          await way.ready(left !== undefined);
        } catch (e) {
          const reason: string = e.message;
          if (route.by === 'official' && surelyUnsent()) leaveOfficial(reason);
          if (progress.unanswered)
            outbox.record(key, { ...progress, unanswered: { ...progress.unanswered, later: reason } });
          throw Error(left ? notBegun(progress, reason) : reason);
        }
      }
      // Sends message id with ask, and rejects with what followed by why it did not go out; prefixed says of the text whether it goes behind the
      // agent prefix. A try that failed says nothing about an earlier one without an answer: a message is refused for much besides the message,
      // such as a login that ran out.
      const attempt = async <T>(id: string, what: string, ask: () => Promise<T>, prefixed?: boolean): Promise<T> => {
        const earlier = progress.unanswered?.id === id ? progress.unanswered : undefined;
        const asked = {
          id,
          ...(way.forgets && { at: earlier?.at ?? now() }),
          ...(prefixed !== undefined && { prefixed }),
        };
        progress.unanswered = asked;
        outbox.record(key, progress);
        try {
          const answer = await ask();
          delete progress.unanswered;
          return answer;
        } catch (e) {
          const reason = way.failure(e);
          if (way.unsure(e)) progress.unanswered = { ...asked, reason };
          else if (earlier) progress.unanswered = { ...earlier, later: reason };
          else delete progress.unanswered;
          if (route.by === 'official' && surelyUnsent()) leaveOfficial(refusedBefore(reason));
          else outbox.record(key, progress);
          throw Error(what + reason);
        }
      };
      const prefixed = boundPrefix(progress) ?? (way.takesPrefix && prefixOn);
      if (!progress.text) {
        progress.text = await attempt(key, '', () => way.text(prefixed), prefixed);
        if (prefixed) progress.prefixed = true;
        outbox.record(key, progress);
      }
      const text = progress.text;
      for (const [i, a] of attachments.entries()) {
        if (Object.hasOwn(progress.attachments, a.id)) continue;
        progress.attachments[a.id] = await attempt(a.id, notOut(i, a), () => way.attachment(a, text));
        outbox.record(key, progress);
      }
      const docs = docAccess && (await way.openDocs(text, docAccess));
      const ids = attachments.length ? attachments.map((a) => progress.attachments[a.id] ?? null) : undefined;
      return { ...way.receipt(text, ids), ...(prefixed && { prefixed }), ...docs };
    },
  };
}
