// An explicit final answer, preserved in the transcript even when no card is sent.
export const silentReply = '[[NORN_SILENT]]';

export function isSilentReply(body: { text: string; truncated?: boolean }) {
  return !body.truncated && body.text.trim() === silentReply;
}

export const noSupplement = '没有要补充的内容。';
