// Reads back what a card about a schedule shows (see feishu/schedule-cards.ts), so that a test can state the card in the words a person
// reads on it instead of in Feishu's card JSON. feishu/schedule-cards-test.ts checks the JSON itself once.
//
// The header comes as title, subtitle, template and the summary when the card has one. The body comes in order: a plain text as its string,
// a grey note as {note}, a row of fields as {fields: {label: value}}, the task panel as {panel, task, open}, and anything else, such as the
// row of buttons or the line that names who clicked, as it is. A label or a panel title marked with a tag reads as 时间（已修改）, and the
// lines under the value of a field follow it after a line break. Text that is not plain text, such as a task in markdown, stays as it is,
// so that a test that expects a string fails on it.

type Element = { tag: string; [key: string]: any };

const tagMarkup = /\s*<text_tag[^>]*>(.*?)<\/text_tag>/;

// The words of a label or a panel title: its markdown without the grey font and the bold, with its tag in brackets.
function words(markdown: string) {
  const text = markdown.replace(/<\/?font[^>]*>/g, '').replaceAll('**', '');
  const tag = text.match(tagMarkup);
  return tag ? `${text.replace(tagMarkup, '')}（${tag[1]}）` : text;
}

const isPlain = (e: Element | undefined) => e?.tag === 'div' && e.text?.tag === 'plain_text';

function isFieldRow(e: Element) {
  return (
    e.tag === 'column_set' &&
    e.columns.every((c: Element) => c.elements[0]?.tag === 'markdown' && c.elements.slice(1).every(isPlain))
  );
}

function read(e: Element): unknown {
  if (isPlain(e)) return e.text.text_color === 'grey' ? { note: e.text.content } : e.text.content;
  if (e.tag === 'collapsible_panel' && e.elements.length === 1 && isPlain(e.elements[0]))
    return { panel: words(e.header.title.content), task: e.elements[0].text.content, open: e.expanded };
  if (isFieldRow(e)) {
    const fields = e.columns.map((c: Element) => [
      words(c.elements[0].content),
      c.elements
        .slice(1)
        .map((x: Element) => x.text.content)
        .join('\n'),
    ]);
    return { fields: Object.fromEntries(fields) };
  }
  return e;
}

export function readScheduleCard(card: any) {
  return {
    title: card.header.title.content,
    subtitle: card.header.subtitle?.content,
    template: card.header.template,
    ...(card.config.summary && { summary: card.config.summary.content }),
    body: card.body.elements.map(read),
  };
}
