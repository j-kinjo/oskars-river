#!/usr/bin/env node
// Oskar's River — build script
// Wraps app.js + style.css + data into dist/index.html
// Does NOT depend on index.template.html

const fs   = require('fs');
const path = require('path');
const ROOT = __dirname;
const DIST = path.join(ROOT, 'dist');

for (const f of ['app.js', 'style.css', 'foods.json']) {
  if (!fs.existsSync(path.join(ROOT, f))) {
    console.error(`ERROR: missing ${f}`); process.exit(1);
  }
}

fs.mkdirSync(DIST, { recursive: true });

const appJs  = fs.readFileSync(path.join(ROOT, 'app.js'),    'utf8');
console.log(`  app.js: ${(appJs.length/1024).toFixed(0)}KB, starts: ${appJs.slice(0,60).replace(/\n/g,' ')}`);
console.log(`  BOLUS_EVENTS in app.js: ${appJs.includes('var BOLUS_EVENTS')}`);
console.log(`  __BUILD_ID__ in app.js: ${appJs.includes('__BUILD_ID__')}`);
console.log(`  build 66 in app.js: ${appJs.includes('build 20260326-66')}`);
const css    = fs.readFileSync(path.join(ROOT, 'style.css'), 'utf8');
const foods  = fs.readFileSync(path.join(ROOT, 'foods.json'), 'utf8');
const histPath = path.join(ROOT, 'history.json');
const history  = fs.existsSync(histPath) ? fs.readFileSync(histPath, 'utf8') : '[]';

const buildNum  = process.env.BUILD_NUMBER || process.env.GITHUB_RUN_NUMBER || 'dev';
const buildDate = new Date().toISOString().slice(0,10).replace(/-/g,'');
const buildId   = `${buildDate}-${buildNum}`;

// ── Pre-build: run sync tests ─────────────────────────────────────────────
const testPath = path.join(ROOT, 'river-sync.test.js');
if (fs.existsSync(testPath)) {
  const { execSync } = require('child_process');
  try {
    execSync(`node ${testPath}`, { stdio: 'inherit' });
    console.log('  sync tests: ✓ passed');
  } catch (_e) {
    console.error('ERROR: river-sync.test.js failed — aborting build');
    process.exit(1);
  }
} else {
  console.warn('  sync tests: river-sync.test.js not found — skipping');
}

let js = appJs;
// app.js uses __BUILD_ID__ as a placeholder token
// Replace __BUILD_ID__ tokens AND any residual literal stamps
js = js.replace(/__BUILD_ID__/g, `build ${buildId}`);
js = js.replace(/build 2026\d{4}-\d+/g, `build ${buildId}`);
js = js.replace(/fillText\('build [^']+'/g, `fillText('build ${buildId}'`);
// Note: BOLUS_EVENTS is now a live alias for LOGGED_EVENTS in app.js — no re-injection needed.
js = `window.__RIVER_HISTORY__ = ${history};\n\n` + js;

// Read favicon from index.template.html if it exists, otherwise use default
let favicon = `<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><circle cx='16' cy='16' r='15' fill='%23050912' stroke='%233ecfa0' stroke-width='1.5'/><path d='M8 22 Q10 16 16 16 Q22 16 24 10' fill='none' stroke='%233ecfa0' stroke-width='2' stroke-linecap='round'/><circle cx='16' cy='16' r='2.5' fill='%233ecfa0'/></svg>" type="image/svg+xml">`;

// Try to get the meta/link tags from the template
const tmplPath = path.join(ROOT, 'index.template.html');
let extraHead = '';
if (fs.existsSync(tmplPath)) {
  const tmpl = fs.readFileSync(tmplPath, 'utf8');
  // Extract everything between <head> and </head> except style/script
  const headMatch = tmpl.match(/<head>([\s\S]*?)<\/head>/);
  if (headMatch) {
    extraHead = headMatch[1]
      .replace(/<link[^>]*stylesheet[^>]*href="style\.css"[^>]*>/g, '')
      .replace(/<script[^>]*app\.bundle\.js[^>]*><\/script>/g, '')
      .replace(/<style>[\s\S]*?<\/style>/g, '')
      .replace(/<script>[\s\S]*?<\/script>/g, '')
      .replace(/<title>[^<]*<\/title>/g, '')
      .trim();
  }
}

// Extract body content from template (without script/style)
let bodyContent = '';
if (fs.existsSync(tmplPath)) {
  const tmpl = fs.readFileSync(tmplPath, 'utf8');
  const bodyMatch = tmpl.match(/<body[^>]*>([\s\S]*?)<\/body>/);
  if (bodyMatch) {
    bodyContent = bodyMatch[1]
      .replace(/<script[^>]*>[\s\S]*?<\/script>/g, '')
      .trim();
    // Replace BUILD_ID placeholder in body HTML (same token as app.js)
    bodyContent = bodyContent.replace(/__BUILD_ID__/g, `build ${buildId}`);
    // Fix splash screen build text opacity — 0.2 is near-invisible
    bodyContent = bodyContent.replace(
      /color:rgba\(40,55,50,0\.2\)/g,
      'color:rgba(180,210,200,0.55)'
    );
  }
}

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<title>Oskar's River</title>
${extraHead}
<style>
${css}
</style>
</head>
<body>
${bodyContent}
<script>
${js}
</script>
<script src="backfill.js"></script>
<script>
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(function(){});
</script>
</body>
</html>`;

fs.writeFileSync(path.join(DIST, 'index.html'), html);
fs.copyFileSync(path.join(ROOT, 'backfill.js'), path.join(DIST, 'backfill.js'));
console.log('✓ backfill.js copied to dist/');
// ── Offline support: service worker, manifest, icons ─────────────────────
fs.writeFileSync(path.join(DIST, 'sw.js'),
  fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8').replace(/__BUILD_ID__/g, buildId));
fs.copyFileSync(path.join(ROOT, 'manifest.webmanifest'), path.join(DIST, 'manifest.webmanifest'));
fs.mkdirSync(path.join(DIST, 'icons'), { recursive: true });
for (const f of fs.readdirSync(path.join(ROOT, 'icons'))) {
  fs.copyFileSync(path.join(ROOT, 'icons', f), path.join(DIST, 'icons', f));
}
console.log('✓ sw.js, manifest, icons');

// ── School app (TA phone) → dist/school/index.html, single file ──────────
{
  const SD = path.join(ROOT, 'school');
  const out = path.join(DIST, 'school');
  fs.mkdirSync(out, { recursive: true });
  let page = fs.readFileSync(path.join(SD, 'index.html'), 'utf8');
  const sCss = fs.readFileSync(path.join(SD, 'school.css'), 'utf8');
  const sJs  = fs.readFileSync(path.join(SD, 'school.js'), 'utf8');
  page = page.replace('<link rel="stylesheet" href="school.css">', () => `<style>\n${sCss}\n</style>`);
  page = page.replace('<script src="school.js"></script>', () => `<script>\n${sJs}\n</script>`);
  page = page.replace('</body>', `<!-- build ${buildId} -->\n</body>`);
  fs.writeFileSync(path.join(out, 'index.html'), page);
  fs.copyFileSync(path.join(SD, 'manifest.webmanifest'), path.join(out, 'manifest.webmanifest'));
  console.log(`✓ dist/school/index.html: ${(page.length/1024).toFixed(0)}KB`);
}

const kb = (html.length/1024).toFixed(0);
console.log(`✓ dist/index.html: ${kb}KB  [build ${buildId}]`);
console.log(`  history: ${JSON.parse(history).length} entries`);
console.log(`  foods: ${JSON.parse(foods).length} items`);
console.log(`  fixes present: histAt=${js.includes('EMPTY = { bg: 7.0')}, updateHUD=${js.includes("isNaN(d.bg)")}`);
console.log(`Build complete`);

// Cache-busting headers for GitHub Pages CDN
fs.writeFileSync(path.join(DIST, '_headers'), [
  '/*',
  '  Cache-Control: no-cache, no-store, must-revalidate',
  '  Pragma: no-cache',
  '  Expires: 0',
  ''
].join('\n'));
console.log('✓ _headers: cache busting enabled');
