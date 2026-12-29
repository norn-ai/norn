// Text that came from outside, with every character that some reader takes for the end of a line written as an escape.
export function oneLine(text: string) {
  return text.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, (c) =>
    c === '\n'
      ? '\\n'
      : c === '\r'
        ? '\\r'
        : c === '\t'
          ? '\\t'
          : '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  );
}
