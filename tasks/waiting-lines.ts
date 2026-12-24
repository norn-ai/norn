import { wallTime } from '../feishu/outbound-cards.ts';
import type { Listed, OwnerOn, Place, Shown, WaitingView } from './waiting.ts';

// The words of what waits on the owner and what the owner waits on (see waiting.ts), as norn task waiting prints them and as the first
// prompt of each session of the resident agent carries them (see sessionPreamble in topics/resident.ts). norn task loads this on the machine
// of the agent, apart from the view, which the control plane puts together.

// The view as the agent reads it, with the times of its items as wall times on the day of now: what waits on the owner, then what the owner
// waits on, each line naming the topic by its title, its chat and its id.
export function waitingLines(view: WaitingView, now: number) {
  const time = (at: number) => wallTime(at, now);
  const onOwner = (item: WaitingView['onOwner']['items'][number]) => {
    const topic = placeText(item.topic);
    switch (item.kind) {
      case 'blocked':
        return `${topic}的 Agent 正在终端里等待操作，要所有者到终端里处理。`;
      case 'request':
        // No card can take the answer. Not every deployment has the web page.
        if (item.waitsOn) {
          const onPage = item.onWeb ? '，或者在列出待处理事项的网页上回答（有这个网页时）' : '';
          return `${topic}的 Agent ${item.waitsOn}，要所有者到终端里处理${onPage}。`;
        }
        return `${topic}有一张「${item.request}」卡片在等所有者点。`;
      case 'draft': {
        const to = item.direct ? `发给${item.to}的私聊` : `发到「${item.to}」`;
        const failure = item.failure != null ? `上次发送失败：${item.failure}。` : '';
        return `${topic}起草的消息在等所有者确认：${to}，「${item.text}」，${time(item.since)} 起草。${failure}`;
      }
      case 'proposal': {
        const what = item.change ? `修改定时任务「${item.name}」（${item.change}）` : `新建「${item.name}」`;
        return `${topic}提交的定时任务在等所有者点确认：${what}，${item.schedule}，「${item.task}」，${time(item.since)} 发出卡片，${time(item.expiresAt)} 过期。`;
      }
    }
  };
  const ownerOn = (item: Shown<OwnerOn>) => {
    const topic = placeText(item.topic);
    if (item.kind === 'topic') return `${topic}：${item.status}，最近活动 ${time(item.activeAt)}。`;
    const askers = item.askers.map((asker) => `${placeText(asker)}的 Agent`).join('、');
    return `${askers} 请${topic}做的事还没有回复：${item.status}，最近一次交给它消息是 ${time(item.since)}。`;
  };
  return [group('在等所有者处理的事', view.onOwner, onOwner), group('所有者在等的事', view.ownerOn, ownerOn)].join(
    '\n\n',
  );
}

// A topic in a line of the view, by its title, its chat and its id; a background ask, which has no chat, by its title and its id.
const placeText = ({ topicId, title, chat }: Place) =>
  chat ? `话题「${title}」（在「${chat}」，话题 ID ${topicId}）` : `后台会话「${title}」（ID ${topicId}）`;

// One group of the view under its heading, a line per item, how many more there are, and what could not be read; or that there is nothing.
function group<T>(heading: string, { items, more, missing }: Listed<T>, line: (item: T) => string) {
  if (!items.length && !missing) return `${heading}：没有。`;
  const lines = [`${heading}：`, ...items.map((item) => `- ${line(item)}`)];
  if (more) lines.push(`另外还有 ${more} 项没有列出。`);
  if (missing) lines.push(`${missing.join('、')}没有读全，可能还有没列出的。`);
  return lines.join('\n');
}
