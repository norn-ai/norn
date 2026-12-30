// The note of an input (see SessionInput): what norn tells an agent besides what the input says. It goes into the terminal behind the text of
// its input, between two lines of its own, so that the agent does not take it for what was said, and so that it can be taken out again where
// the conversation is read back from the machine as what people and agents said to each other.
const opening = '[Bridge] 附注（不是上面这条消息的内容）';
const closing = '[Bridge] 附注结束';

export function withNote(text: string, note: string | undefined) {
  return note === undefined ? text : `${text}\n\n${opening}\n${note}\n${closing}`;
}

// A note in the text of a conversation, with the blank line before it. The machine cuts a long text, and a note that lost its end that way
// lasts to the end of the text.
const lineEnd = '(?=\\n|$)';
const noteIn = new RegExp(
  `\\n*${RegExp.escape(opening)}${lineEnd}[^]*?(?:\\n${RegExp.escape(closing)}${lineEnd}|$)`,
  'g',
);

export const withoutNotes = (text: string) => text.replace(noteIn, '');
