// Matches unindented top-level `key: value` lines where keys contain only ASCII letters, digits, `_`, or `-`.
const TOP_LEVEL_KEY_VALUE = /^([A-Za-z0-9_-]+):\s*(.*)$/;

function stripTrailingCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

// Removes matching outer single or double quotes while leaving unmatched quotes untouched.
function stripQuotes(value: string): string {
  if (value.length < 2) {
    return value;
  }
  const first = value[0];
  const last = value[value.length - 1];
  if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
    return value.slice(1, -1);
  }
  return value;
}

// Parses a leading `---` frontmatter block into top-level key-value pairs and returns the remaining Markdown body.
export function parseSkillMarkdownFrontmatter(content: string): {
  meta: Array<[string, string]>;
  body: string;
} {
  const lines = content.split('\n');
  const firstLine = lines[0] !== undefined ? stripTrailingCr(lines[0]) : '';
  if (firstLine !== '---') {
    return { meta: [], body: content };
  }

  let endIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (stripTrailingCr(lines[i] ?? '') === '---') {
      endIndex = i;
      break;
    }
  }
  if (endIndex === -1) {
    return { meta: [], body: content };
  }

  const meta: Array<[string, string]> = [];
  for (let i = 1; i < endIndex; i++) {
    const line = stripTrailingCr(lines[i] ?? '');
    const match = TOP_LEVEL_KEY_VALUE.exec(line);
    if (!match) {
      continue;
    }
    const [, key, rawValue] = match;
    const value = (rawValue ?? '').trim();
    if (!key || !value) {
      continue;
    }
    meta.push([key, stripQuotes(value)]);
  }

  const bodyLines = lines.slice(endIndex + 1);
  let start = 0;
  while (start < bodyLines.length && stripTrailingCr(bodyLines[start] ?? '').trim() === '') {
    start++;
  }
  const body = bodyLines.slice(start).join('\n');

  return { meta, body };
}

// Reads the top-level `name` field from a SKILL.md frontmatter block, or returns null when absent or empty.
export function parseSkillNameFromSkillMd(text: string): string | null {
  const { meta } = parseSkillMarkdownFrontmatter(text);
  const entry = meta.find(([key]) => key === 'name');
  const value = entry?.[1]?.trim();
  return value || null;
}
