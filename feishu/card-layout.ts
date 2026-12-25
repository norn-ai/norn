import { card, plain, grey } from './request-cards.ts';
import { summaryOf } from './message-cards.ts';
import { hideAddressesInPlainText } from './card-text.ts';
// The layout that Bridge's cards of facts share (see schedule-cards.ts and topic-cards.ts): a header in a colour, the facts that a person
// checks as small labelled fields, two to a row, and a long text of a person or an agent in a panel. Such a text and the values of the
// fields are shown as plain text, never as markdown.

// The tag beside a field or a panel title where a change makes something differ from what it was.
export const changedTag = "<text_tag color='orange'>已修改</text_tag>";
// A text of at most this many lines and characters shows open; a longer one is folded.
const openText = { lines: 4, length: 200 };
// How much of a text a card shows where it only tells what an agent was given, and the agent has the whole: a length that fits a card
// whatever characters the text holds.
export const shownTextLength = 1000;

// A card whose header says what happened (title), in its colour (template), and, when subtitle is given, of what. summary, when given, is
// what the chat list and notifications show instead of the title.
export function headed(
  header: { title: string; subtitle?: string; template: string; summary?: string },
  elements: object[],
) {
  const base = card(header.title, header.template, elements);
  return {
    ...base,
    config: { ...base.config, ...(header.summary && { summary: summaryOf(header.summary) }) },
    header: {
      ...base.header,
      ...(header.subtitle && {
        subtitle: { tag: 'plain_text', content: hideAddressesInPlainText(header.subtitle) },
      }),
    },
  };
}

// A fact on a card: its label, its value, whether a change made it differ from what it was, and a line under the value, such as what it
// was before.
export type Field = { label: string; value: string; changed?: boolean; under?: string };
// A label is Bridge's own words, so it can be markdown, which carries its grey and the tag of a change. The value may come from a person
// or an agent, so it is plain text.
function fieldColumn(field: Field) {
  const label = `<font color='grey'>${field.label}</font>` + (field.changed ? ' ' + changedTag : '');
  return {
    tag: 'column',
    width: 'weighted',
    weight: 1,
    vertical_spacing: '4px',
    elements: [
      { tag: 'markdown', content: label, text_size: 'notation' },
      plain(field.value),
      ...(field.under ? [grey(field.under)] : []),
    ],
  };
}
// Fields two to a row, in their order. A field left over at the end has its row to itself and keeps its left edge with the fields above.
export function fieldRows(fields: Field[]) {
  const rows: object[] = [];
  for (let i = 0; i < fields.length; i += 2)
    rows.push({ tag: 'column_set', horizontal_spacing: '16px', columns: fields.slice(i, i + 2).map(fieldColumn) });
  return rows;
}

// Whether text is short enough to show open.
export const isShort = (text: string) =>
  text.split('\n').length <= openText.lines && [...text].length <= openText.length;
// Text in a panel titled heading, Bridge's own words, that a click opens or folds; changed marks a text that a change replaced.
export function textPanel(
  heading: string,
  text: string,
  { open, changed = false }: { open: boolean; changed?: boolean },
) {
  return {
    tag: 'collapsible_panel',
    expanded: open,
    header: {
      title: { tag: 'markdown', content: `**${heading}**` + (changed ? ' ' + changedTag : '') },
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    border: { color: 'grey', corner_radius: '5px' },
    padding: '8px',
    elements: [plain(text)],
  };
}
