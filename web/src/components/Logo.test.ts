import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';

const webRoot = join(import.meta.dirname, '..', '..');

function faviconHref(html: string): string | null {
  return /<link\s+rel="icon"\s+href="([^"]+)"/.exec(html)?.[1] ?? null;
}

test('both HTML entry pages share the norn mark favicon and drop the old herdr data URI', () => {
  const indexHtml = readFileSync(join(webRoot, 'index.html'), 'utf8');
  const connectHtml = readFileSync(join(webRoot, 'connect.html'), 'utf8');

  const indexIcon = faviconHref(indexHtml);
  const connectIcon = faviconHref(connectHtml);

  expect(indexIcon).toBe('/src/norn-mark.svg');
  expect(connectIcon).toBe(indexIcon);
  expect(indexHtml).not.toContain('data:image/svg+xml');
  expect(connectHtml).not.toContain('data:image/svg+xml');
  expect(existsSync(join(webRoot, indexIcon!.slice(1)))).toBe(true);
});

test('norn-mark.svg is norn’s own 512x512 mark rather than herdr’s sheep', () => {
  const mark = readFileSync(join(webRoot, 'src', 'norn-mark.svg'), 'utf8');

  expect(mark).toContain('viewBox="0 0 512 512"');
  expect(mark).not.toContain('M2794 3710');
});
