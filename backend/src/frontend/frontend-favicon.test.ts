// @vitest-environment node
// Pins the dashboard favicon (idea #4673): without a <link rel="icon"> the
// browser requests /favicon.ico from the apex, which 404s. The icon is a
// same-origin SVG under frontend/ so the deploy rsync publishes it and the
// /porssi CSP (img-src 'self') allows it.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const FRONTEND = resolve(dirname(fileURLToPath(import.meta.url)), '../../../frontend');

describe('dashboard favicon (idea #4673)', () => {
  const html = readFileSync(resolve(FRONTEND, 'index.html'), 'utf8');

  it('links a relative SVG icon in <head>', () => {
    const head = html.slice(0, html.indexOf('</head>'));
    expect(head).toMatch(/<link\s+rel="icon"\s+type="image\/svg\+xml"\s+href="\.\/favicon\.svg">/);
  });

  it('ships the linked file as a standalone SVG with no script', () => {
    const path = resolve(FRONTEND, 'favicon.svg');
    expect(existsSync(path)).toBe(true);
    const svg = readFileSync(path, 'utf8');
    expect(svg).toMatch(/^<svg\s[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    expect(svg).not.toMatch(/<script|\son\w+=/i);
  });
});
