#!/usr/bin/env node
/**
 * stage_site.js - copy only real site files from output/ into a clean deploy directory.
 *
 * Usage: node stage_site.js [SRC=output] [DEST=_deploy] [--list]
 *   --list   print every staged path (sorted) instead of the summary; used to diff deploys
 *
 * Why: `wrangler pages deploy output` published everything in output/, including notes and
 * scripts that were copied in by hand (ASSET-CREDITS.md, spread-sitemap-dates.mjs,
 * podcast-*.md) and the {{placeholder}} page templates. The deploy now ships DEST, built
 * from an allowlist: anything not matching it stays out and is listed in the log, so a new
 * kind of file is a visible decision rather than a silent leak.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2).filter(a => !a.startsWith('--'));
const LIST = process.argv.includes('--list');
const SRC = path.resolve(args[0] || 'output');
const DEST = path.resolve(args[1] || '_deploy');

// File types a static page or its assets can need.
const ALLOWED_EXT = new Set([
  '.html', '.css', '.js', '.json', '.xml', '.txt', '.webmanifest',
  '.ico', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif',
  '.woff', '.woff2', '.ttf', '.otf', '.pdf', '.mp4', '.webm',
]);
// Cloudflare Pages control files (no extension).
const ALLOWED_NAMES = new Set(['_headers', '_redirects']);
// Top-level directories that are build inputs, not pages. functions/ is deployed by
// wrangler from the repo root, never as static files.
const EXCLUDED_TOP_DIRS = new Set(['templates', 'functions', 'seomachine', 'node_modules']);
// .json is only for Pages routing and web manifests, never data dumps.
const ALLOWED_JSON = new Set(['_routes.json', 'manifest.json', 'site.webmanifest']);

function allowed(rel) {
  const parts = rel.split('/');
  if (parts.some(p => p.startsWith('.') && p !== '.well-known')) return false;
  if (parts.length > 1 && EXCLUDED_TOP_DIRS.has(parts[0])) return false;
  const name = parts[parts.length - 1];
  if (ALLOWED_NAMES.has(name)) return parts.length === 1;
  const ext = path.extname(name).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) return false;
  if (ext === '.json' && !ALLOWED_JSON.has(name)) return false;
  return true;
}

function walk(dir, base = '') {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(path.join(dir, e.name), rel));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

if (!fs.existsSync(path.join(SRC, 'index.html'))) {
  console.error(`::error::stage_site: ${SRC}/index.html not found`);
  process.exit(1);
}
if (DEST === SRC || DEST.startsWith(SRC + path.sep)) {
  console.error('::error::stage_site: DEST must be outside SRC');
  process.exit(1);
}

fs.rmSync(DEST, { recursive: true, force: true });
const files = walk(SRC).sort();
const kept = [], dropped = [];
for (const rel of files) {
  if (!allowed(rel)) { dropped.push(rel); continue; }
  const to = path.join(DEST, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(path.join(SRC, rel), to);
  kept.push(rel);
}

if (LIST) {
  console.log(kept.join('\n'));
} else {
  console.log(`stage_site: ${kept.length} files staged to ${path.relative(process.cwd(), DEST) || DEST}, ${dropped.length} left out`);
  for (const rel of dropped) console.log(`  left out: ${rel}`);
}
