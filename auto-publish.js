#!/usr/bin/env node
/**
 * auto-publish.js — Automated guide publishing with interlinking
 *
 * Runs daily via GitHub Actions. Publishes every publish-schedule.json entry that is
 * still pending and whose date is today or earlier, oldest first (a skipped, delayed or
 * failed run is caught up on the next run instead of losing that guide). For each:
 *   1. Copies draft from drafts/guides/[slug] → output/guides/[slug]
 *   2. Adds interlinks: new page ↔ existing pages
 *   3. Updates publish-schedule.json status
 * then rebuilds the guides hub from all live guides (build_guides_hub.js, fails loudly)
 * and runs normalize_pages + schema + sitemap + redirects generation.
 *
 * Usage: node auto-publish.js [YYYY-MM-DD] [--dry-run]
 *   YYYY-MM-DD  act as if today were that date (UTC)
 *   --dry-run   only list what is due, change nothing
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const guidesHub = require('./build_guides_hub.js');

const ROOT = __dirname;
const OUTPUT = path.join(ROOT, 'output');
const DRAFTS = path.join(ROOT, 'drafts', 'guides');
const SCHEDULE_FILE = path.join(ROOT, 'publish-schedule.json');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function today() {
  const d = new Date();
  return d.toISOString().slice(0, 10); // YYYY-MM-DD
}

function log(msg) {
  console.log(`[auto-publish] ${msg}`);
}

function readFile(p) {
  return fs.readFileSync(p, 'utf-8');
}

function writeFile(p, content) {
  fs.writeFileSync(p, content, 'utf-8');
}

function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Read <title> of a published page at urlPath (e.g. "/crypto-licenses/vasp-license/")
 * and return a short human-readable label. Strips " | CryptoLicenses.net" suffix
 * and takes the part before the first em/en dash or pipe separator.
 */
function getPageTitle(urlPath) {
  const filePath = path.join(OUTPUT, urlPath.replace(/^\//, ''), 'index.html');
  if (!fs.existsSync(filePath)) return null;
  const html = readFile(filePath);
  const match = html.match(/<title>([^<]+)<\/title>/);
  if (!match) return null;
  let title = match[1]
    .replace(/\s*\|\s*CryptoLicenses\.net\s*$/i, '')
    .trim();
  const sepMatch = title.match(/^(.+?)\s*[—–|]\s*/);
  if (sepMatch) title = sepMatch[1].trim();
  return title || null;
}

// ---------------------------------------------------------------------------
// 1. Check schedule
// ---------------------------------------------------------------------------

// Everything pending whose date has come, oldest first. Comparing YYYY-MM-DD strings
// is a date comparison. Entries with a malformed date are refused rather than skipped.
function getDue(schedule, targetDate) {
  for (const item of schedule) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(item.date || '')) {
      throw new Error(`publish-schedule.json: ${item.slug} has a malformed date "${item.date}"`);
    }
  }
  return schedule
    .filter(item => item.status === 'pending' && item.date <= targetDate)
    .sort((a, b) => a.date.localeCompare(b.date));
}

// ---------------------------------------------------------------------------
// 2. Copy draft → output
// ---------------------------------------------------------------------------

function publishDraft(slug) {
  const src = path.join(DRAFTS, slug);
  const dest = path.join(OUTPUT, 'guides', slug);

  if (!fs.existsSync(src)) {
    throw new Error(`Draft not found: ${src}`);
  }

  if (fs.existsSync(dest)) {
    log(`WARNING: ${dest} already exists, overwriting`);
  }

  copyDirSync(src, dest);
  log(`Copied: drafts/guides/${slug} → output/guides/${slug}`);
  return dest;
}

// ---------------------------------------------------------------------------
// 3. Interlinking
// ---------------------------------------------------------------------------

/**
 * Add "Related Guides" links to the newly published page.
 * Inserts links before the FAQ section or before the CTA block.
 */
function addLinksToNewPage(slug, guideConfig, schedule) {
  const filePath = path.join(OUTPUT, 'guides', slug, 'index.html');
  let html = readFile(filePath);

  // Build related guides links
  const relatedGuides = (guideConfig.related_guides || [])
    .filter(g => {
      // Only link to guides that are already published
      const entry = schedule.find(s => s.slug === g);
      return entry && entry.status === 'published' ||
             fs.existsSync(path.join(OUTPUT, 'guides', g, 'index.html'));
    });

  const relatedPages = guideConfig.related_pages || [];

  if (relatedGuides.length === 0 && relatedPages.length === 0) return;

  // Build the related guides HTML block
  const guideLinks = relatedGuides.map(g => {
    const entry = schedule.find(s => s.slug === g);
    const title = entry ? entry.title : g.replace(/-/g, ' ');
    return `                <li><a href="/guides/${g}/">${title}</a></li>`;
  }).join('\n');

  const pageLinks = relatedPages.map(p => {
    const name = getPageTitle(p) || p.replace(/\//g, ' ').trim().replace(/\b\w/g, c => c.toUpperCase());
    return `                <li><a href="${p}">${name}</a></li>`;
  }).join('\n');

  const relatedBlock = `
        <!-- Related Content — auto-published -->
        <section class="guide-section" id="related">
            <div class="section-label">Related Resources</div>
            <h2 class="section-h2">Continue <em>Reading</em></h2>
            ${guideLinks ? `<h3 style="font-family:'JetBrains Mono',monospace;font-size:0.75rem;text-transform:uppercase;letter-spacing:0.06em;color:var(--accent);margin-bottom:0.75rem;">Related Guides</h3>
            <ul style="list-style:none;padding:0;margin-bottom:1.5rem;">
${guideLinks}
            </ul>` : ''}
            ${pageLinks ? `<h3 style="font-family:'JetBrains Mono',monospace;font-size:0.75rem;text-transform:uppercase;letter-spacing:0.06em;color:var(--accent);margin-bottom:0.75rem;">Related Services</h3>
            <ul style="list-style:none;padding:0;">
${pageLinks}
            </ul>` : ''}
        </section>`;

  // Insert before FAQ section or before footer
  if (html.includes('<!-- FAQ')) {
    html = html.replace('<!-- FAQ', relatedBlock + '\n        <!-- FAQ');
  } else if (html.includes('class="faq')) {
    html = html.replace(/(<div[^>]*class="[^"]*faq)/, relatedBlock + '\n        $1');
  } else if (html.includes('<footer')) {
    html = html.replace('<footer', relatedBlock + '\n    <footer');
  }

  writeFile(filePath, html);
  log(`Added related links to /guides/${slug}/`);
}

/**
 * Add links TO the new guide FROM existing pages.
 * Scans pages matching related_pages + other published guides and inserts
 * contextual links where relevant keywords appear.
 */
function addLinksFromExistingPages(slug, guideConfig, scheduleData) {
  const keywords = guideConfig.keywords_to_anchor || {};
  const targetUrl = `/guides/${slug}/`;

  if (Object.keys(keywords).length === 0) return;

  // Collect all HTML files in output
  const pagesToScan = [];

  // Scan related pages
  for (const relPage of (guideConfig.related_pages || [])) {
    const filePath = path.join(OUTPUT, relPage.replace(/^\//, ''), 'index.html');
    if (fs.existsSync(filePath)) pagesToScan.push(filePath);
  }

  // Scan other published guides
  for (const entry of scheduleData) {
    if (entry.slug === slug) continue;
    if (entry.status !== 'published') continue;
    const filePath = path.join(OUTPUT, 'guides', entry.slug, 'index.html');
    if (fs.existsSync(filePath)) pagesToScan.push(filePath);
  }

  // Also scan the how-to-get-crypto-license guide (always published)
  const howToGuide = path.join(OUTPUT, 'guides', 'how-to-get-crypto-license', 'index.html');
  if (fs.existsSync(howToGuide) && !pagesToScan.includes(howToGuide)) {
    pagesToScan.push(howToGuide);
  }

  let linkedCount = 0;

  for (const filePath of pagesToScan) {
    let html = readFile(filePath);

    // Skip if already has a link to this guide
    if (html.includes(targetUrl)) continue;

    let modified = false;

    for (const [keyword, url] of Object.entries(keywords)) {
      if (url !== targetUrl) continue;

      // Case-insensitive search in text content (not inside tags or existing links)
      // Only replace first occurrence in prose paragraphs
      const regex = new RegExp(
        `(<p[^>]*>[^<]*?)\\b(${escapeRegex(keyword)})\\b([^<]*?</p>)`,
        'i'
      );

      if (regex.test(html) && !html.includes(`href="${targetUrl}"`)) {
        html = html.replace(regex, (match, before, kw, after) => {
          // Don't link if already inside an <a> tag
          if (before.includes('<a ') && !before.includes('</a>')) return match;
          return `${before}<a href="${targetUrl}">${kw}</a>${after}`;
        });
        modified = true;
        break; // One link per page is enough
      }
    }

    if (modified) {
      writeFile(filePath, html);
      linkedCount++;
      log(`Added link to /guides/${slug}/ from ${path.relative(OUTPUT, filePath)}`);
    }
  }

  log(`Interlinked ${linkedCount} existing pages → /guides/${slug}/`);
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// 4. Run post-publish scripts (the guides hub is rebuilt by build_guides_hub.js, see main)
// ---------------------------------------------------------------------------

function runPostPublishScripts() {
  // Order matters: normalize_pages.js applies the accessibility/markup fixes to the freshly
  // copied draft (and every other page); add_schema.js rebuilds the JSON-LD; generate_sitemap.js
  // then reads each page's dateModified from that JSON-LD, so it has to run after add_schema.js.
  log('Running normalize_pages.js...');
  execSync('node normalize_pages.js output', { cwd: ROOT, stdio: 'inherit' });

  log('Running add_schema.js...');
  execSync(`node add_schema.js "${OUTPUT}"`, { cwd: ROOT, stdio: 'inherit' });

  log('Running generate_sitemap.js...');
  execSync('node generate_sitemap.js', { cwd: ROOT, stdio: 'inherit' });

  log('Running generate_redirects.js...');
  execSync('node generate_redirects.js output', { cwd: ROOT, stdio: 'inherit' });
}

// ---------------------------------------------------------------------------
// 6. Update schedule file
// ---------------------------------------------------------------------------

function markAsPublished(scheduleData, slug) {
  const entry = scheduleData.schedule.find(s => s.slug === slug);
  if (entry) {
    entry.status = 'published';
  }
  writeFile(SCHEDULE_FILE, JSON.stringify(scheduleData, null, 2));
  log(`Marked ${slug} as published in schedule`);
}

// ---------------------------------------------------------------------------
// 7. Update HTML sitemap page
// ---------------------------------------------------------------------------

function updateHtmlSitemap(slug, title) {
  const sitemapPath = path.join(OUTPUT, 'sitemap', 'index.html');
  if (!fs.existsSync(sitemapPath)) return;

  let html = readFile(sitemapPath);

  // Find the Guides section and add the new link
  const guidesMarker = /(<a href="\/guides\/[^"]*">[^<]*<\/a>\s*)+/;
  if (guidesMarker.test(html)) {
    html = html.replace(guidesMarker, (match) => {
      return match + `\n                <a href="/guides/${slug}/">${title}</a>`;
    });
    writeFile(sitemapPath, html);
    log(`Updated HTML sitemap with /guides/${slug}/`);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  // Allow date override via CLI arg: node auto-publish.js 2026-04-05 [--dry-run]
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const dateOverride = args.find(a => /^\d{4}-\d{2}-\d{2}$/.test(a)) || null;
  const targetDate = dateOverride || today();

  log(`Checking schedule for pending guides due on or before ${targetDate}...`);

  if (!fs.existsSync(SCHEDULE_FILE)) {
    log('No publish-schedule.json found, exiting');
    process.exit(0);
  }

  const scheduleData = JSON.parse(readFile(SCHEDULE_FILE));
  const toPublish = getDue(scheduleData.schedule, targetDate);
  const next = scheduleData.schedule
    .filter(x => x.status === 'pending' && x.date > targetDate)
    .sort((a, b) => a.date.localeCompare(b.date))[0];

  if (toPublish.length === 0) {
    log(`Nothing due. Next pending: ${next ? `${next.slug} on ${next.date}` : 'none'}. Exiting.`);
    process.exit(0);
  }

  log(`Found ${toPublish.length} guide(s) due: ${toPublish.map(g => `${g.slug} (${g.date})`).join(', ')}`);
  const overdue = toPublish.filter(g => g.date < targetDate);
  if (overdue.length) log(`Catching up ${overdue.length} overdue guide(s) from missed runs`);
  if (dryRun) {
    log('--dry-run: nothing changed.');
    process.exit(0);
  }

  const interlinking = scheduleData.interlinking?.guide_links || {};

  for (const entry of toPublish) {
    const { slug, title } = entry;
    log(`\n========== Publishing: ${slug} ==========`);

    // Step 1: Copy draft to output
    publishDraft(slug);

    // Step 2: Add interlinks TO new page
    const guideConfig = interlinking[slug] || {};
    addLinksToNewPage(slug, guideConfig, scheduleData.schedule);

    // Step 3: Add interlinks FROM existing pages
    addLinksFromExistingPages(slug, guideConfig, scheduleData.schedule);

    // Step 4: Update HTML sitemap
    updateHtmlSitemap(slug, title);

    // Step 5: Mark as published
    markAsPublished(scheduleData, slug);
  }

  // Step 6: Rebuild the guides hub from every live guide (throws if it cannot)
  guidesHub.build({ log });

  // Step 7: Run sitemap, schema, redirects
  runPostPublishScripts();

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `slugs=${toPublish.map(g => g.slug).join(', ')}\n`);
  }

  log('\n========== All done! ==========');
  log(`Published: ${toPublish.map(g => g.slug).join(', ')}`);
  log('Ready for deploy.');
}

main();
