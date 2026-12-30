import { oneLine } from '../capabilities/one-line.ts';
import type { GoalStore } from './store.ts';

// What the agent of a topic is told as a turn of it starts: the open todos of the owner that were asked in the topic. Whoever organizes the
// goals records most of them from outside the topic, so its agent does not know of them, and without this they stay open after the owner
// settled them in the topic.

// The most todos that the note lists, and the most characters of the question of each.
const mostListed = 5;
const mostChars = 80;

// The note for the agent of topic topicId, or nothing when no todo waits. said is the message of the owner that starts the turn. The page on
// which the owner answers a todo sends the answer to the topic first, with the question quoted, and completes the todo only then: the todo
// that said quotes has its answer, and is left out (see answeredBy).
export function waitingNote(store: GoalStore, topicId: string, said?: string) {
  const open = store.waitingOnOwner(topicId);
  const answered = said === undefined ? undefined : answeredBy(said, open);
  const waiting = open.filter((todo) => todo !== answered);
  if (!waiting.length) return undefined;
  const listed = waiting.slice(0, mostListed);
  const omitted = waiting.length - listed.length;
  return [
    `这个话题里有 ${waiting.length} 条待办还在等所有者处理：`,
    ...listed.map((todo) => `- ${todo.id} ${beginning(oneLine(todo.text))}`),
    ...(omitted ? [`另有 ${omitted} 条没有列出，用 norn goal 看全部。`] : []),
    '已经得到回答、已经做完或者不用做了的，用 norn goal done --todo <ID> 了结。没有变化就不用管，也不要在回复里提这份清单。',
  ].join('\n');
}

// The todo among todos that said answers, if it quotes the first sentence of just one of them. Several questions may begin alike, and then
// nothing tells which one was meant: naming one that has its answer costs the agent a look, and leaving out one that has none would leave it
// open. A message that happens to hold a question whole leaves it out as well, for one turn.
function answeredBy<T extends { text: string }>(said: string, todos: T[]): T | undefined {
  const quoting = plain(said);
  const quoted = todos.filter((todo) => quoting.includes(firstSentence(plain(todo.text))));
  return quoted.length === 1 ? quoted[0] : undefined;
}

function beginning(text: string) {
  const chars = [...text];
  return chars.length > mostChars ? chars.slice(0, mostChars).join('') + '…' : text;
}

// Text as it reads without the marks of links, emphasis, code and quotes, which a page may drop or add when it quotes a question.
function plain(text: string) {
  return text
    .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
    .replace(/[*`>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const firstSentence = (text: string) => text.split(/(?<=[。！？!?])|(?<=\.)\s+/u)[0].trim();
