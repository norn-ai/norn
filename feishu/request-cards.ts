import crypto from 'node:crypto';
import type { CardActionEvent } from '@larksuite/channel';
import { hideAddressesInPlainText } from './card-text.ts';
import type { AgentRequest, Answer, Decision, RequestQuestion } from '../sessions/session-types.ts';
// Feishu cards (JSON 2.0) for the requests an agent waits on (see AgentRequest in agent-runtime.ts), and the answers read back from their clicks
// (see Topics.click). Text from the agent is shown as plain text, never as markdown.
// What a submitted form holds, by the names of its elements (see SDK's CardActionEvent).
export type Form = NonNullable<CardActionEvent['action']['formValue']>;
// The callback values of the buttons of Bridge's cards: of a request card here, of the picker (see adoption.ts), of a card that
// confirms a schedule (see schedule-cards.ts), of the card that binds a chat (see
// chat-bindings.ts) and of the card of a message drafted to send as the owner (see draftCard in outbound-cards.ts).
export type ButtonValue = {
  bind?: true;
  request?: string;
  check?: string;
  render?: number;
  decision?: Decision;
  questions?: number;
  adopt?: boolean;
  schedule?: 'confirm' | 'cancel';
  proposal?: string;
  draft?: 'send' | 'edit' | 'drop' | 'cancel' | 'correct';
  deliveryId?: string;
};
// A click on a card of Bridge from someone on the app's allowlist (see Platforms.cardAction): the message of the card, who clicked, the
// value of the button or dropdown, which Feishu returns as Bridge drew it, what its form held, and the option a dropdown chose.
export type Click = {
  messageId: string;
  operator: { openId: string };
  action: { value?: ButtonValue; formValue?: Form; option?: string };
};
const decisions = {
  allow: { label: '允许', type: 'primary', template: 'green' },
  allow_always: { label: '总是允许', type: 'default', template: 'green' },
  deny: { label: '拒绝', type: 'danger', template: 'red' },
};
const refused = '用户在飞书中拒绝了这次操作';
export const title = (r: AgentRequest) => (r.kind === 'question' ? 'Agent 提问' : '权限确认 · ' + r.toolName);
// What a card shows. A runtime may count request ids from 1 again after a restart, as herdr does, so an id alone can name another request.
// The fields go in the order and the places that they had before the runtime interface, so that the cards of permissions posted then keep
// their check; those of questions, whose questions changed shape, are drawn again once they are clicked (see #applyClick in
// topics/request-cards.ts).
export function check(r: AgentRequest) {
  const choices = r.kind === 'question' ? [undefined, r.questions] : [r.decisions, undefined];
  const shown = [r.kind, r.toolName, r.description, r.inputPreview, ...choices];
  return crypto.createHash('sha256').update(JSON.stringify(shown)).digest('hex').slice(0, 16);
}
// Building blocks shared with the adoption cards and the cards without a header (see adoption.ts and message-cards.ts).
// Every plain text element of a card goes through here, so that no address reaches Feishu's content audit (see card-text.ts).
export const plain = (content: string) => ({
  tag: 'div',
  text: { tag: 'plain_text', content: hideAddressesInPlainText(content) },
});
// Secondary plain text, small and grey, in a documented JSON 2.0 text style.
export const grey = (content: string) => ({
  tag: 'div',
  text: { tag: 'plain_text', content: hideAddressesInPlainText(content), text_size: 'notation', text_color: 'grey' },
});
// s cut to n code points, the last one an ellipsis.
export const clip = (s: string, n: number) => ([...s].length > n ? [...s].slice(0, n - 1).join('') + '…' : s);
export const card = (heading: string, template: string, elements: object[]) => ({
  schema: '2.0',
  config: { update_multi: true },
  header: { title: { tag: 'plain_text', content: hideAddressesInPlainText(heading) }, template },
  body: { elements },
});
// open_id comes from the app's allowlist, which only holds ou_ ids.
export const by = (text: string, openId: string) => ({ tag: 'markdown', content: `${text} · <at id=${openId}></at>` });
// Who decided what a card asks: the person openId, who clicked it, or the owner on the web page (see tasks/decisions.ts).
export type Decider = { openId: string } | 'web';
// The line of a settled card that says what was decided, such as 允许, and by whom.
export const decidedBy = (what: string, who: Decider) =>
  who === 'web' ? plain(`已在网页上${what}`) : by('已' + what, who.openId);
// An option of a select: the text shown and the value that a submission carries.
export const option = (content: string, value: string) => ({ text: { tag: 'plain_text', content }, value });
// A select of one option in a form, showing the option whose value is initial when given.
export const select = (name: string, placeholder: string, options: object[], initial?: string) => ({
  tag: 'select_static',
  name,
  width: 'fill',
  placeholder: { tag: 'plain_text', content: placeholder },
  options,
  ...(initial != null ? { initial_option: initial } : {}),
});
// A form whose button submits what its elements hold together with the button's callback value.
export const submitForm = (name: string, elements: object[], label: string, value: ButtonValue) => ({
  tag: 'form',
  name,
  elements: [
    ...elements,
    {
      tag: 'button',
      text: { tag: 'plain_text', content: label },
      type: 'primary',
      form_action_type: 'submit',
      name: 'submit',
      behaviors: [{ type: 'callback', value }],
    },
  ],
});
const describe = (r: AgentRequest) => [r.description, r.inputPreview].flatMap((x) => (x ? [plain(x)] : []));
// What a submitted form holds for question i: the 其他 text, which takes precedence, and the indexes of the chosen options.
function choice(form: Form | undefined, i: number) {
  const typed = form?.['other' + i],
    other = typeof typed === 'string' ? typed.trim() : '';
  return {
    other,
    picked: [form?.['q' + i] ?? []]
      .flat()
      .filter((x) => typeof x === 'string' && /^\d+$/.test(x))
      .map(Number),
  };
}
// Whether a form answers all n questions. Checked when the click arrives, before the request is read from the runtime. A card
// that an earlier release drew for a question without content has a form for none (see answerable), which answers nothing.
export const answered = (n: unknown, form: Form | undefined) =>
  Number(n) > 0 &&
  Array.from({ length: Number(n) }, (_, i) => choice(form, i)).every((c) => c.other || c.picked.length);
// A question without options has only the 其他 input.
function question(q: RequestQuestion, i: number, form?: Form) {
  const c = choice(form, i),
    list = q.options,
    options = list.map((o, j) => option(o.label, String(j)));
  const text = [
    (q.header ? q.header + '：' : '') + q.question,
    ...list.filter((o) => o.description).map((o) => `· ${o.label}：${o.description}`),
  ].join('\n');
  const menu = !list.length
    ? []
    : q.multiple
      ? [
          {
            tag: 'multi_select_static',
            name: 'q' + i,
            width: 'fill',
            placeholder: { tag: 'plain_text', content: '选择一项或多项' },
            options,
            ...(c.picked.length ? { selected_values: c.picked.map(String) } : {}),
          },
        ]
      : [select('q' + i, '选择一项', options, c.picked.length ? String(c.picked[0]) : undefined)];
  return [
    plain(text),
    ...menu,
    {
      tag: 'input',
      name: 'other' + i,
      width: 'fill',
      placeholder: { tag: 'plain_text', content: '其他（填写后以此为准）' },
      ...(c.other ? { default_value: c.other } : {}),
    },
  ];
}
// Whether request r can be answered anywhere but in the terminal: a permission says what it takes, and a question what it asks. A runtime
// that could not read the whole of a request reports it without that, and an answer would be an empty one.
export const answerable = (r: AgentRequest) =>
  r.kind === 'question' ? Boolean(r.questions?.length) : Boolean(r.decisions?.some((d) => decisions[d]));
// The card of a waiting request. Every drawing needs its own render number: the channel drops a click that repeats the card, person and
// button value of an earlier one. form holds the choices of a submission to keep when a question card is drawn again, and unsure says that
// nobody knows whether the agent got an earlier submission.
export function pending(r: AgentRequest, render: number, form?: Form, unsure = false) {
  const value = { request: r.id, check: check(r), render };
  const template = r.kind === 'question' ? 'blue' : 'orange';
  if (!answerable(r)) return card(title(r), template, [...describe(r), plain('只能到终端里处理')]);
  const note = unsure ? [plain('上次提交的回答没有结果，不能确定 Agent 有没有收到。可以再提交一次')] : [];
  if (r.kind === 'question')
    return card(title(r), template, [
      ...note,
      submitForm(
        'answers',
        (r.questions ?? []).flatMap((q, i) => question(q, i, form)),
        '提交',
        { ...value, questions: r.questions?.length ?? 0 },
      ),
    ]);
  const buttons = (r.decisions ?? [])
    .filter((d) => decisions[d])
    .map((d) => ({
      tag: 'column',
      width: 'auto',
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: decisions[d].label },
          type: decisions[d].type,
          behaviors: [{ type: 'callback', value: { ...value, decision: d } }],
        },
      ],
    }));
  return card(title(r), template, [
    ...note,
    ...describe(r),
    { tag: 'column_set', horizontal_spacing: '8px', columns: buttons },
  ]);
}
// The answer a click gives request r: a decision, with the message that tells the agent that the person refused in Feishu for deny; or
// the answers, a list of strings per question text. Null for a decision the request does not offer, a question left unanswered, or a request
// that only the terminal can answer.
export function answerOf(r: AgentRequest, { value, formValue }: Click['action']): Answer | null {
  if (!answerable(r)) return null;
  if (r.kind !== 'question') {
    const d = value?.decision;
    if (!d || !r.decisions?.includes(d) || !decisions[d]) return null;
    return d === 'deny' ? { decision: d, message: refused } : { decision: d };
  }
  const answers: Record<string, string[]> = {};
  for (const [i, q] of (r.questions ?? []).entries()) {
    const c = choice(formValue, i),
      labels = c.other ? [c.other] : c.picked.map((j) => q.options[j]?.label).filter((x): x is string => Boolean(x));
    if (!labels.length) return null;
    answers[q.question] = q.multiple ? labels : labels.slice(0, 1);
  }
  return { answers };
}
// The card once someone answered from Feishu or on the web page: the answer and who gave it, without buttons.
export function settled(r: AgentRequest, a: Answer, who: Decider) {
  if ('decision' in a) {
    const d = decisions[a.decision];
    return card(title(r), d.template, [...describe(r), decidedBy(d.label, who)]);
  }
  // Answers come only for a question (see answerOf).
  const questions = r.kind === 'question' ? (r.questions ?? []) : [];
  return card(title(r), 'green', [
    ...questions.map((q) => plain(`${q.question}\n回答：${a.answers[q.question].join('、')}`)),
    decidedBy('回答', who),
  ]);
}
// Cards of records whose request is gone; only the title is kept in the record.
export const expired = (heading: string) => card(heading, 'grey', [plain('已失效，Agent 不再等待这个请求')]);
export const failed = (heading: string) => card(heading, 'grey', [plain('提交失败。Agent 仍在等待时会重新发送卡片')]);
// The agent got an answer that Bridge gave, and nothing says any more which one.
export const answeredSomehow = (heading: string) => card(heading, 'green', [plain('已回答')]);
// The request is over after an answer of which nobody knows whether the agent got it.
export const endedUnsure = (heading: string) =>
  card(heading, 'grey', [plain('Agent 不再等待这个请求。之前提交的回答没有结果，不能确定 Agent 有没有收到')]);
