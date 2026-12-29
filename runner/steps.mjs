/**
 * Step handlers for the Update-all runner. DRY RUN (default) works in a sandbox copy of the folders the
 * scripts use, and never writes live CSVs, the schema repo, the database or Squarespace. LIVE handlers are
 * not enabled yet: every step refuses to run live until Alan switches it on (see the parking lot).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { coverage, coverageLine, productSchemaNamesFromTitles, TABS } from './coverage.mjs';
import { checkImports, missingMessage } from './import-check.mjs';
import { diff07 } from './diff-07.mjs';
import { applyChoices, heldItems, simulatedHeld } from './held-reviews.mjs';
import { publishRemovals, livePublish, removalNotes, removalCounts, removalDetails, publishSharedFile, blockedByChanges } from './publish-live.mjs';
import { liveDbIngest, csvImport, DB_TYPES, TYPE_FILES, affectedUrls } from './db-live.mjs';
import { liveIngestSteps } from './ingest-live.mjs';
import { checkPages, knownPageUrls, loadFingerprints, planSummary } from './content-check.mjs';
import { EMPTY_COMPARE, parseCompare, emptyPosts, emptyPostNotes, feedsNote, goneCountText } from './blog-gone.mjs';
import { landingReviewNotes } from './landing-reviews.mjs';
import { mergeChoiceProducts } from './review-choice-products.cjs';
import { refreshPreflight } from './monday-refresh.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const WEB = 'G:/Dropbox/alan ranger photography/Website Code';
export const SHARED = `${WEB}/alan-shared-resources`;
const SCHEMA_TOOLS = `${WEB}/Schema Tools`;
const { readCsvObjects, writeCsv, pathKey } = await import(pathToFileURL(`${SCHEMA_TOOLS}/scripts/csv-builders/lib.mjs`).href);
const { deletedBlogPosts, planDeletedPostCleanup, isLikelyProductSchemaJson } = await import(pathToFileURL(`${SCHEMA_TOOLS}/scripts/lib/stale-schema-cleanup.mjs`).href);
const { SITE_UA, retryAfterMs } = await import(pathToFileURL(`${SCHEMA_TOOLS}/scripts/lib/site-identity.mjs`).href);
export { retryAfterMs };
const PY_ENV = { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', SCHEMA_TOOLS_DRY_RUN: '1', ALAN_SITE_GAP_SECONDS: '2' };

// ---------- runner-wide pacing for alanranger.com ----------
const SITE_STATE = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'AlanUpdateAllRunner', 'site-state.json');
const SITE_GAP_MS = 4000;
export const COOL_DOWN_MS = 30 * 60 * 1000;

export function readSiteState() {
  try { return JSON.parse(fs.readFileSync(SITE_STATE, 'utf8')); } catch { return {}; }
}
function writeSiteState(patch) {
  fs.mkdirSync(path.dirname(SITE_STATE), { recursive: true });
  fs.writeFileSync(SITE_STATE, JSON.stringify({ ...readSiteState(), ...patch }));
}
export const record429 = () => writeSiteState({ last429At: new Date().toISOString() });

/** Every runner request to alanranger.com goes through here: ≥4 s apart (across runs), 429s recorded. */
export async function siteFetch(url, opts = {}) {
  const wait = SITE_GAP_MS - (Date.now() - Date.parse(readSiteState().lastRequestAt || 0));
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  writeSiteState({ lastRequestAt: new Date().toISOString() });
  const res = await fetch(url, opts);
  if (res.status === 429) {
    record429();
    writeSiteState({ last429: { url, method: opts.method || 'GET', contextId: res.headers.get('x-contextid'), retryAfterMs: retryAfterMs(res.headers) } });
  }
  return res;
}

export function sh(cmd, args, { cwd, env = {}, timeoutMs = 15 * 60 * 1000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, windowsHide: true });
    let stdout = ''; let stderr = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: String(e) }); });
  });
}

const tail = (s, n = 400) => String(s || '').slice(-n);

/**
 * A failed script in one plain line — "Blog posts generator couldn't start: missing code library playwright" — and
 * its full output for the step's Details (never cut off mid-name).
 */
export function scriptFailure(name, run) {
  const out = `${run.stderr || ''}\n${run.stdout || ''}`;
  const lib = out.match(/Cannot find (?:package|module) '([^']+)'/);
  const first = out.split(/\r?\n/).map((l) => l.trim()).find((l) => /^(\w*Error\b|Error:|Traceback|error:)/.test(l) && !l.startsWith('Error.captureStackTrace'));
  const plain = lib ? `${name} couldn't start: missing code library ${lib[1]}` : `${name} failed: ${(first || tail(out, 240).trim()).slice(0, 300)}`;
  const todo = lib ? 'reinstall it (npm install in the project that needs it), then press Resume' : 'resume the run; tell Claude if it fails again';
  return { plain, todo, details: out.split(/\r?\n/).filter((l) => l.trim()).slice(-80) };
}
const ensureDry = (ctx) => { if (ctx.mode !== 'dry') throw new Error('LIVE mode is not enabled for this step yet'); };

// ---------- readable results: info (expected, nothing to do) / check (look at it, with what to do) / problem ----------
const note = (level, text, todo) => (todo ? { level, text, todo } : { level, text });
export const info = (text) => note('info', text);
export const check = (text, todo) => note('check', text, todo);
export const problem = (text, todo) => note('problem', text, todo);
/** Dry runs say what would happen; live runs say what did. */
export const verb = (ctx, dry, live) => (ctx.mode === 'live' ? live : dry);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Data rows in a CSV (quote-aware: multi-line cells count once). */
export function csvRows(text) {
  let rows = 0; let q = false; let content = false;
  for (const c of text) {
    if (c === '"') q = !q;
    if (!q && c === '\n') { if (content) rows += 1; content = false; } else if (c !== '\r') content = true;
  }
  return Math.max(0, rows + (content ? 1 : 0) - 1);
}
const lines = (file) => csvRows(fs.readFileSync(file, 'utf8'));

/** What a stage run's sandbox was seeded with (seedSandbox): [{ stage, run_id, rel, published }]. */
const SEEDED_FILE = 'seeded.json';

/** Sandbox mirror: <root>/Schema Tools/scripts and <root>/alan-shared-resources/{csv,csv processed,outputs/...}. */
export function sandboxFor(ctx) {
  // Live promotes a dry run: its sandbox IS that dry run's sandbox (the files the dry run reported).
  const root = ctx.promote?.sandbox || path.join(ctx.sandboxBase || path.join(os.tmpdir(), 'update-all'), String(ctx.runId));
  return { root, scripts: path.join(root, 'Schema Tools', 'scripts'), shared: path.join(root, 'alan-shared-resources') };
}

function copyDir(src, dest, filter = () => true) {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (!filter(e)) continue;
    const s = path.join(src, e.name); const d = path.join(dest, e.name);
    if (e.isDirectory()) copyDir(s, d, filter); else fs.copyFileSync(s, d);
  }
}

function buildSandbox(ctx) {
  const sb = sandboxFor(ctx);
  if (fs.existsSync(path.join(sb.root, '.ready'))) return sb;
  copyDir(`${SCHEMA_TOOLS}/scripts`, sb.scripts, (e) => !['__pycache__', 'node_modules'].includes(e.name));
  copyDir(`${SHARED}/csv`, path.join(sb.shared, 'csv'), (e) => e.name !== 'archive');
  copyDir(`${SHARED}/csv processed`, path.join(sb.shared, 'csv processed'), (e) => !/\.(bak|old)$/i.test(e.name) && e.name !== 'credentials');
  copyDir(`${SHARED}/outputs/schema/products`, path.join(sb.shared, 'outputs', 'schema', 'products'));
  fs.mkdirSync(path.join(sb.shared, 'outputs', 'reports'), { recursive: true });
  fs.writeFileSync(path.join(sb.root, '.ready'), new Date().toISOString());
  return sb;
}

// ---------- 1. pre-flight ----------
async function query(ctx, pathAndQuery) {
  return ctx.store?.query ? ctx.store.query(pathAndQuery) : [];
}

/** A problem stops the run, a check warns; an info note is only shown (returned). */
function fileNote(note, failures, checks) {
  if (note?.level === 'problem') failures.push(note);
  else if (note?.level === 'check') checks.push(note);
  return note?.level === 'info' ? [note] : [];
}

async function preflight(ctx) {
  const checks = []; const failures = []; const counts = {};
  const softOrHard = (msg, todo) => (ctx.mode === 'dry' ? checks.push(check(msg, todo)) : failures.push(problem(msg, todo)));
  const refresh = await refreshPreflight(ctx.store, ctx.mode);
  counts.monday_refresh = refresh.counts;
  const infos = fileNote(refresh.note, failures, checks);
  const running = await query(ctx, 'fault_monitor_runs?select=id,status,last_tick_at&status=in.(running,started)&order=last_tick_at.desc&limit=1');
  if (running?.length) softOrHard(`① audit run ${running[0].id} is in progress`, 'wait for ① to finish');
  const lock = path.join(SHARED, 'csv', '.update-all.lock');
  counts.auto_sync = fs.existsSync(lock) && JSON.parse(fs.readFileSync(lock, 'utf8')).runId === ctx.runId ? 'paused (csv/.update-all.lock held by this run)' : 'NOT paused';
  if (counts.auto_sync === 'NOT paused') softOrHard('Shared-resources auto-sync is not paused', 'check csv/.update-all.lock on the PC');
  const gate = await sh('node', ['scripts/faq-layout-fixtures.mjs'], { cwd: SCHEMA_TOOLS });
  counts.faq_fixture_gate = gate.code === 0 ? 'pass' : 'fail';
  if (gate.code !== 0) failures.push(problem(`FAQ fixture gate failed: ${tail(gate.stdout + gate.stderr, 200)}`, 'fix the FAQ extractor before running'));
  const missing = missingSecrets();
  if (missing.length) failures.push(problem(`Missing keys on the PC: ${missing.join(', ')}`, 'add them to the .env.local files'));
  counts.code_libraries = codeLibraries(failures, checks);
  counts.site_status = await siteChecks(ctx, softOrHard, failures);
  const bad = failures.length || checks.length;
  return { counts, notes: [...failures, ...checks, ...infos],
    plain: bad ? 'Pre-flight found something to look at (below).' : 'Pre-flight passed: Monday full refresh not running, no ① running, auto-sync paused, FAQ gate passed, keys present, code libraries present, site up.',
    details: [`site status ${counts.site_status}`, `FAQ fixture gate ${counts.faq_fixture_gate}`, `auto-sync ${counts.auto_sync}`, `code libraries ${counts.code_libraries}`] };
}

/** Every code library the generators and scripts import is installed (else the run stops here) and listed in its package.json. */
function codeLibraries(failures, checks) {
  const r = checkImports();
  r.missing.forEach((m) => failures.push(problem(missingMessage(m), `reinstall it: npm install in ${m.file.split(/[\\/]/)[0]}, then start the run again`)));
  r.unlisted.forEach((u) => checks.push(check(`Code library ${u.pkg} is installed in ${u.project} but not listed in its package.json, so a future install would remove it`, `add it to that package.json (npm install --save ${u.pkg} in ${u.project})`)));
  return r.missing.length ? `missing: ${r.missing.map((m) => m.pkg).join(', ')}` : r.unlisted.length ? `unlisted: ${r.unlisted.map((u) => u.pkg).join(', ')}` : 'all present and listed';
}

/** Cool-down since the last 429 seen by this PC, then the home page status (with 429 retries). */
async function siteChecks(ctx, softOrHard, failures) {
  const last429 = Date.parse(readSiteState().last429At || 0);
  if (Date.now() - last429 < COOL_DOWN_MS) softOrHard(`alanranger.com rate-limited this PC at ${new Date(last429).toISOString()}`, 'wait for the 30-minute cool-down');
  const site = await siteStatus(ctx.siteRetries ?? 4);
  if (site === 429) softOrHard('alanranger.com is rate limiting (429) after retries', 'wait before a live run');
  else if (site !== 200) failures.push(problem(`alanranger.com returned ${site}`, 'check the site is up'));
  return site;
}

/** The same honest identity as the feed fetches (a fake Chrome UA from Node gets 429s: batch 8 diagnosis). */
export const UA = SITE_UA;

/** One lightweight check of the home page (HEAD, CDN-cached, no body). */
export const siteProbe = (url = 'https://www.alanranger.com/') => siteFetch(url, { method: 'HEAD', headers: { 'User-Agent': UA } });

/** Home page status; on 429 waits Retry-After (or 60 s, at most 10 min) and retries. */
async function siteStatus(tries) {
  let status = 0;
  for (let i = 0; i < tries; i += 1) {
    const res = await siteProbe().catch(() => null);
    status = res?.status || 0;
    if (status !== 429) return status;
    const wait = Math.min(retryAfterMs(res.headers) ?? 60000, 10 * 60 * 1000);
    if (i < tries - 1) await new Promise((r) => setTimeout(r, wait));
  }
  return status;
}

const SECRETS = [
  [`${WEB}/Chat AI Bot/.env.local`, ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']],
  [`${WEB}/AI GEO Audit/.env.local`, ['SQUARESPACE_API_KEY_CURSOR']],
  [`${WEB}/apps-dashboard/.env.local`, ['MC_SUPABASE_URL', 'MC_SUPABASE_SERVICE_KEY']]
];
function missingSecrets() {
  return SECRETS.flatMap(([file, keys]) => {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    return keys.filter((k) => !new RegExp(`^${k}=.+`, 'm').test(text)).map((k) => `${path.basename(path.dirname(file))}:${k}`);
  });
}

// ---------- 2. build CSVs ----------
const BUILT = ['01-blog-posts.csv', '02-beginners-photography-lessons.csv', '03-photographic-workshops-near-me.csv',
  '04-photography-services-courses-mentoring.csv', '05-photo-workshops-uk-landscape.csv', '08-landing-and-service-pages.csv'];

const BUILDERS = `${SCHEMA_TOOLS}/scripts/csv-builders`;
const DRYRUN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dryrun');

const FEED_CACHE = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'AlanCsvBuilders', 'feeds');

/** Fresh read-only feeds (site JSON paced 6 s; event items only when new; Commerce API) into a sandbox copy of the cache. */
async function refreshFeeds(sb) {
  const feeds = path.join(sb.root, 'feeds');
  fs.cpSync(FEED_CACHE, feeds, { recursive: true });
  for (const script of ['fetch-feeds.mjs', 'fetch-event-items.mjs', 'fetch-commerce-products.mjs']) {
    const r = await sh('node', [script], { cwd: BUILDERS, env: { CSV_BUILDERS_FEEDS: feeds }, timeoutMs: 30 * 60 * 1000 });
    if (r.code !== 0) return { error: `${script}: ${tail(r.stderr || r.stdout)}` };
  }
  return { feeds };
}

/** P16: Alan's saved 08 choices (bau_page_choices) as { pathKey: choice } for the builder. */
async function pageChoices(ctx, sb) {
  const rows = (await query(ctx, 'bau_page_choices?select=url,choice')) || [];
  const file = path.join(sb.root, '08-page-choices.json');
  fs.writeFileSync(file, JSON.stringify(Object.fromEntries(rows.map((r) => [pathKey(r.url), r.choice]))));
  return { file, count: rows.length };
}

/** Each page new in 06 that Alan hasn't classified: one Needs Alan item with a suggested type and three buttons. */
function newPageItems(csv) {
  const file = path.join(csv, '08-new-pages-pending.json');
  const pending = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { pending: [], excluded: [] };
  return { pending: pending.pending, excluded: pending.excluded,
    needsAlan: pending.pending.map((p) => ({ kind: 'new_08_page', count: 1, url: p.url, suggested: p.suggested, file: 'new page in 06: choose Service, Landing or Exclude' })) };
}

async function buildCsvs(ctx) {
  ensureDry(ctx);
  const sb = buildSandbox(ctx);
  const csv = path.join(sb.shared, 'csv');
  const fresh = await refreshFeeds(sb);
  if (fresh.error) return { notes: [problem(`Feed fetch failed: ${fresh.error}`, 'resume the run (fetches are retried)')] };
  const choices = await pageChoices(ctx, sb);
  const env = { CSV_BUILDERS_OUT: csv, CSV_BUILDERS_LIVE_CSV: `${SHARED}/csv`, CSV_BUILDERS_FEEDS: fresh.feeds, CSV_BUILDERS_08_CHOICES: choices.file,
    CSV_BUILDERS_SIMULATE_06: (ctx.simulateNew08 || []).join(',') };
  for (const script of ['build-exact.mjs', 'build-raw01-api.mjs']) {
    const r = await sh('node', [script], { cwd: BUILDERS, env });
    if (r.code !== 0) return { notes: [problem(`${script} failed: ${tail(r.stderr)}`, 'resume the run')] };
  }
  const reportFile = path.join(sb.root, 'byte-compare-report.json');
  const cmp = await sh('node', ['byte-compare.mjs'], { cwd: BUILDERS, env: { ...env, EXACT_DIR: csv, REPORT: reportFile } });
  const counts = Object.fromEntries([...BUILT, 'raw-01-products-sqsp-export.csv'].map((f) => [f, lines(path.join(csv, f))]));
  const changed = cmp.stdout.split('\n').filter((l) => l.includes('.csv:') && !/wholeFile=true/.test(l)).map((l) => l.replace(/ formatting=.*?genuine=/, ' genuine=').slice(0, 220));
  const pages = newPageItems(csv);
  const notes = [];
  if (changed.length) notes.push(info(`${plural(changed.length, 'CSV')} changed since the last export because the site content changed; ${verb(ctx, 'they would replace', 'they replaced')} the saved CSVs.`));
  if (pages.pending.length) notes.push(info(`${plural(pages.pending.length, 'new page')} found in 06, waiting for your choice under Needs Alan (no schema until you choose).`));
  return { counts: { ...counts, new_08_pages: pages.pending.length, excluded_by_choice: pages.excluded.length, saved_08_choices: choices.count }, needsAlan: pages.needsAlan, notes,
    plain: `${verb(ctx, 'Would rebuild', 'Rebuilt')} ${BUILT.length + 1} CSVs from Squarespace${changed.length ? `; ${changed.length} changed since the last export` : '; none changed'}.`,
    details: changed, outputs: [`${csv} (sandbox)`, reportFile] };
}

// ---------- 3 / 11. ingest (recording mock over a fresh read-only production snapshot) ----------
async function snapshotFor(ctx, sb) {
  const file = path.join(sb.root, 'prod-snapshot.json');
  if (fs.existsSync(file)) return file;
  const snap = {
    csv_metadata: await ctx.store.queryAll('csv_metadata?select=*'),
    page_entities: await ctx.store.queryAll('page_entities?select=id,url,kind,date_start,date_end,raw,csv_metadata_id'),
    v_events_for_chat: await ctx.store.query('v_events_for_chat?select=*&order=event_url.asc&limit=5000')
  };
  fs.writeFileSync(file, JSON.stringify(snap));
  return file;
}

async function dryIngest(ctx, types, reportName) {
  ensureDry(ctx);
  const sb = buildSandbox(ctx);
  const reportFile = path.join(sb.root, reportName);
  const r = await sh('node', ['--import', './register.mjs', 'run-dry-ingest.mjs'], { cwd: DRYRUN,
    env: { TEST_DIR: path.join(sb.shared, 'csv'), DRY_TYPES: types.join(','), REPORT: reportFile, DRY_SNAPSHOT: await snapshotFor(ctx, sb) } });
  if (r.code !== 0) return { notes: [problem(`Dry ingest failed: ${tail(r.stderr)}`, 'resume the run')], error: 'dry ingest failed' };
  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  const counts = Object.fromEntries(report.map((t) => [t.csvType, `${t.rows_after} rows, ${t.new_rows_vs_manual} new, ${t.duplicates_test} dup`]));
  const dups = report.filter((t) => t.duplicates_test > 0).map((t) => t.csvType);
  const changes = report.filter((t) => t.insert_payload_diffs.only_test);
  const total = changes.reduce((n, t) => n + t.insert_payload_diffs.only_test, 0);
  const notes = dups.length ? [problem(`Duplicates would be created in ${dups.join(', ')}`, 'do not run live; tell Claude')] : [];
  if (total) notes.push(info(`${plural(total, 'database row')} ${verb(ctx, 'would change', 'changed')} because the CSVs changed; 0 duplicates.`));
  return { counts, notes, error: dups.length ? `duplicates in ${dups.join(', ')}` : null, rowsChanged: total,
    details: changes.map((t) => `${t.csvType}: ${t.insert_payload_diffs.only_test} rows ${verb(ctx, 'would change', 'changed')}`), outputs: [reportFile] };
}
/** A blog post, an event and a product from the sandbox CSVs: the step-2 scrape sample (paced, read-only GETs). */
function sampleUrls(csvDir) {
  const firstCell = (file, col) => {
    const rows = fs.readFileSync(path.join(csvDir, file), 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
    const idx = rows[0].split(',').indexOf(col);
    return rows.slice(1).map((r) => r.split(',')[idx]).find((v) => /^https:\/\/www\.alanranger\.com\//.test(v || ''));
  };
  return [firstCell('01-blog-posts.csv', 'Full Url'), firstCell('04-photography-services-courses-mentoring.csv', 'Full Url'),
    firstCell('05-photo-workshops-uk-landscape.csv', 'Full Url')].filter(Boolean);
}

/** Steps 2–4 + Export Mappings with the real handlers against the recording mock; export written into the sandbox. */
async function dryIngestSteps(ctx, sb) {
  const reportFile = path.join(sb.root, 'ingest-steps-2-4.json');
  const exportOut = path.join(sb.shared, 'csv processed', '05-event-product-mappings-latest.csv');
  const r = await sh('node', ['--import', './register.mjs', 'run-dry-ingest-steps.mjs'], { cwd: DRYRUN, timeoutMs: 10 * 60 * 1000,
    env: { DRY_SNAPSHOT: await snapshotFor(ctx, sb), SAMPLE_URLS: sampleUrls(path.join(sb.shared, 'csv')).join(','), EXPORT_OUT: exportOut, REPORT: reportFile } });
  if (r.code !== 0) return { error: `ingest steps 2–4: ${tail(r.stderr)}` };
  const rep = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  const live = fs.readFileSync(`${SHARED}/csv processed/05-event-product-mappings-latest.csv`, 'utf8').split(/\r?\n/).filter(Boolean);
  const fresh = fs.existsSync(exportOut) ? fs.readFileSync(exportOut, 'utf8').split(/\r?\n/).filter(Boolean) : [];
  const liveSet = new Set(live);
  const exp = rep.steps.find((s) => s.step.startsWith('export'));
  return { rep, reportFile, liveRows: live.length - 1, exportRows: exp?.rows ?? 0, rowsChanged: fresh.filter((l) => !liveSet.has(l)).length };
}

/**
 * Test run (read-only): which pages live B would fully re-ingest — every URL in the B CSVs is fetched and its main
 * content fingerprinted against page_content_fingerprints; nothing is written. The Publish live confirmation shows it.
 */
async function dryRefetchPlan(ctx, sb) {
  const texts = DB_TYPES.B.map((t) => fs.readFileSync(path.join(sb.shared, 'csv', TYPE_FILES[t]), 'utf8'));
  const urls = affectedUrls(texts, []);
  const [stored, known] = await Promise.all([loadFingerprints(ctx.store), knownPageUrls(ctx.store)]);
  const t0 = Date.now();
  const plan = planSummary(await checkPages(urls, { stored, known, onProgress: ctx.progress }));
  return { ...plan, check_ms: Date.now() - t0 };
}

const refetchNote = (p) => info(`Live would re-read ${p.reingest} of ${p.checked} pages in full (${Object.entries(p.by_reason).filter(([k]) => k !== 'unchanged').map(([k, v]) => `${k.replace('_', ' ')} ${v}`).join(', ') || 'none changed'}); ${p.unchanged} unchanged are only checked.`);

const ingestPreliminary = async (ctx) => {
  const r = await dryIngest(ctx, ['blog', 'course_events', 'workshop_events', 'course_products', 'workshop_products', 'landing_service_pages'], `update-all-${ctx.runId}-prelim.json`);
  if (r.error) return r;
  const refetch = await dryRefetchPlan(ctx, buildSandbox(ctx));
  r.counts = { ...r.counts, refetch_plan: refetch };
  r.notes = [...r.notes, refetchNote(refetch)];
  const steps = await dryIngestSteps(ctx, buildSandbox(ctx));
  if (steps.error) return { ...r, notes: [problem(steps.error, 'resume the run')] };
  const scraped = steps.rep.steps.filter((s) => s.step.startsWith('content'));
  const failedScrape = scraped.filter((s) => !s.ok).map((s) => s.url);
  const dupes = steps.rep.duplicate_page_entities;
  const counts = { ...r.counts, step2_scraped_sample: `${scraped.length - failedScrape.length}/${scraped.length}`, step2_duplicate_entities: dupes,
    step3_mappings_status: steps.rep.steps.find((s) => s.step.startsWith('mappings'))?.status, step4_finalize_status: steps.rep.steps.find((s) => s.step.startsWith('finalize'))?.status,
    export_rows: steps.exportRows, export_rows_live_file: steps.liveRows, export_rows_changed_vs_live: steps.rowsChanged,
    duplicates_already_in_db: steps.rep.duplicates_already_in_db.length, db_rows_changed: r.rowsChanged };
  const notes = [...r.notes];
  if (dupes) notes.push(problem(`${dupes} duplicate page entities would be created`, 'do not run live; tell Claude'));
  if (failedScrape.length) notes.push(check(`Sample page scrape failed: ${failedScrape.join(', ')}`, 'open the page; resume the run if it loads'));
  if (steps.rowsChanged) notes.push(info(`The event-product links file (05) ${verb(ctx, 'would change', 'changed')} in ${plural(steps.rowsChanged, 'row')} (events added or past events dropped).`));
  const inDb = steps.rep.duplicates_already_in_db;
  const needsAlan = inDb.length ? [{ kind: 'duplicate_page_entities_already_in_db', count: inDb.length, file: inDb.join('; ') }] : [];
  return { counts, notes, needsAlan,
    plain: `${verb(ctx, 'Would ingest', 'Ingested')} the CSVs into the chat database and ${verb(ctx, 'would save', 'saved')} the event-product links (05): ${plural(r.rowsChanged || 0, 'row')} changed, 0 duplicates.`,
    details: [...r.details, `steps 2–4 run with the real handlers ${verb(ctx, 'on the recording mock (no writes)', 'against the database')}; step 2 scraped a ${scraped.length}-URL sample`,
      `export rows ${steps.exportRows} (live file ${steps.liveRows}, ${steps.rowsChanged} changed)`],
    outputs: [...(r.outputs || []), steps.reportFile, `${SHARED}/… sandbox csv processed/05-event-product-mappings-latest.csv`] };
};

/** Final ingest (incl. product_schema from the new 07): what the run writes into the chat database. */
async function finalIngest(ctx) {
  const r = await dryIngest(ctx, ['blog', 'course_events', 'workshop_events', 'course_products', 'workshop_products', 'landing_service_pages', 'product_schema'], `update-all-${ctx.runId}-final.json`);
  if (r.error) return r;
  const written = ctx.mode === 'live' ? r.counts : null;
  return { ...r, counts: { ...r.counts, db_rows_changed: r.rowsChanged, ...(written ? { written } : {}) },
    plain: `${verb(ctx, 'Would ingest', 'Ingested')} the CSVs again, including the new product schema (07): ${plural(r.rowsChanged || 0, 'row')} changed, 0 duplicates.` };
}

// ---------- 4. reviews ----------
/** Google Business Profile fetch (free API) into the sandbox; OAuth files copied in for the fetch only, then removed. */
async function googleFetch(sb) {
  const creds = path.join(sb.shared, 'csv processed', 'credentials');
  copyDir(`${SHARED}/csv processed/credentials`, creds);
  try {
    const before = fs.statSync(path.join(sb.shared, 'csv', 'raw-03b-google-reviews.csv')).mtimeMs;
    const r = await sh('python', ['fetch-google-reviews.py'], { cwd: sb.scripts, env: PY_ENV, timeoutMs: 4 * 60 * 1000 });
    const after = fs.statSync(path.join(sb.shared, 'csv', 'raw-03b-google-reviews.csv')).mtimeMs;
    return { ok: r.code === 0 && after > before, rows: lines(path.join(sb.shared, 'csv', 'raw-03b-google-reviews.csv')), log: tail(r.stdout + r.stderr, 300) };
  } finally {
    fs.rmSync(creds, { recursive: true, force: true });
  }
}

/** combined = DB − excluded − gone from Google + business-level + star-only + new (Schema Tools reconcile script). */
async function reconcile(sb) {
  const r = await sh('python', ['reconcile-combined-vs-db.py'], { cwd: sb.scripts, env: PY_ENV });
  return r.code === 0 ? JSON.parse(r.stdout.trim().split('\n').pop()) : null;
}

function reconcileNote(x) {
  return `${x.combined} combined = ${x.db} in DB − ${x.excluded_dropped} excluded by Alan − ${x.removed_from_google} removed from Google (excluded)`
    + ` − ${x.gone_from_google} newly gone from Google + ${x.business_level} business-level + ${x.star_only} star-only (no text)`
    + ` + ${x.new_not_in_db} new${x.balanced ? '' : ' (DOES NOT BALANCE)'}`;
}

/** Fresh read-only product_reviews snapshot (with ids + exclusion reasons) for the reconcile script. */
async function reviewsSnapshot(ctx, sb) {
  const cols = ['id', 'source', 'source_review_id', 'reviewer_name', 'quote', 'product_slug', 'rating', 'review_date', 'is_excluded', 'exclude_reason'];
  const rows = await ctx.store.queryAll(`product_reviews?select=${cols.join(',')}`);
  writeCsv(path.join(sb.shared, 'csv processed', 'product-reviews-db-snapshot.csv'), cols,
    rows.map((r) => ({ ...r, is_excluded: r.is_excluded ? 'yes' : 'no', exclude_reason: r.exclude_reason || '' })));
}

const MAX_AUTO_EXCLUDE = 5;
const autoReason = (day) => `removed from Google (auto, ${day})`;

/**
 * Standing rule: a Google review no longer returned by the fetch is excluded; an automatic exclusion is lifted
 * when the review comes back. Live only, and only after a good fetch and a balanced reconcile.
 */
export async function applyRemovedFromGoogleRule(ctx, rec, fetchOk) {
  const plan = { exclude: rec?.to_exclude || [], unexclude: rec?.to_unexclude || [] };
  const blocked = !fetchOk || !rec?.balanced || plan.exclude.length > MAX_AUTO_EXCLUDE;
  if (ctx.mode === 'dry' || blocked) return { ...plan, applied: false, blocked };
  const day = new Date().toISOString().slice(0, 10);
  const patch = (id, body) => ctx.store.query(`product_reviews?id=eq.${id}`, { method: 'PATCH', body, prefer: 'return=minimal' });
  for (const r of plan.exclude) await patch(r.id, { is_excluded: true, exclude_reason: autoReason(day) });
  for (const r of plan.unexclude) await patch(r.id, { is_excluded: false, exclude_reason: null });
  return { ...plan, applied: true, blocked: false };
}

function reviewInfo(rec, rule) {
  const verb = rule.applied ? 'excluded' : 'would be excluded';
  return [
    ...(rec?.removed_names || []).map((n) => `${n}: removed from Google, excluded (info)`),
    ...rule.exclude.map((r) => `${r.name}: no longer on Google, ${verb} automatically (info)`),
    ...rule.unexclude.map((r) => `${r.name}: back on Google, automatic exclusion ${rule.applied ? 'lifted' : 'would be lifted'} (info)`)
  ];
}

async function reviews(ctx) {
  ensureDry(ctx);
  const sb = buildSandbox(ctx);
  const fetched = await googleFetch(sb);
  await reviewsSnapshot(ctx, sb);
  const decided = await applyReviewChoices(ctx, sb);
  const r = await sh('python', ['merge-reviews.py'], { cwd: sb.scripts, env: PY_ENV });
  if (r.code !== 0) return { notes: [problem(`Review merge failed: ${tail(r.stdout + r.stderr)}`, 'resume the run')] };
  const held = heldReviewCards(ctx, sb);
  const pending = held.real;
  const rec = await reconcile(sb);
  const rule = await applyRemovedFromGoogleRule(ctx, rec, fetched.ok);
  const notes = reviewInfo(rec, rule).map(info);
  if (!fetched.ok) notes.push(check('The Google reviews fetch failed, so the merge used the last fetched reviews', 'resume the run later; tell Claude if it fails again'));
  if (rec && !rec.balanced) notes.push(check('The review totals do not balance (combined vs database)', 'tell Claude; see Details'));
  if (rule.blocked && rule.exclude.length) notes.push(check(`The removed-from-Google rule was not applied (fetch failed, unbalanced, or more than ${MAX_AUTO_EXCLUDE} at once)`, 'tell Claude'));
  const shadow = shadowSummary(sb);
  if (shadow) notes.push(info(shadow.line));
  if (decided.applied.length) notes.push(info(`${plural(decided.applied.length, 'held review')} you decided on the page ${verb(ctx, 'would be', 'were')} applied (${decided.overrides_added} new override rows).`));
  const needsAlan = [...held.items];
  const otherGone = (rec?.gone_names || []).filter((n) => !n.startsWith('Google '));
  if (otherGone.length) needsAlan.push({ kind: 'reviews_missing_from_combined_still_in_db', count: otherGone.length, file: otherGone.join('; ') });
  return { notes, needsAlan,
    counts: { google_fetched: fetched.ok ? fetched.rows : 'failed', combined_reviews: rec?.combined, db_reviews: rec?.db, google_pending_for_alan: pending,
      choices_applied: decided.applied.length, products_for_choice: held.products, info: reviewInfo(rec, rule), shadow_matcher: shadow?.summary || null },
    plain: `Fetched ${fetched.ok ? fetched.rows : 'no'} Google reviews and merged them with the frozen Trustpilot reviews: ${rec?.combined ?? '?'} reviews${pending ? `, ${pending} new held for you` : ', none new to decide'}.`,
    details: [rec ? reconcileNote(rec) : 'reconcile not run', fetched.ok ? `Google Business Profile fetch OK (read-only${ctx.mode === 'dry' ? ', sandbox' : ''})` : fetched.log],
    outputs: [`${sb.shared}/csv processed/03 – combined_product_reviews.csv (sandbox)`, path.join(sb.shared, 'outputs', 'reports', 'shadow-review-matcher-LATEST.json')] };
}

/** Alan's page choices for held reviews → 15 overrides (+ alias list) before the merge (dry: the sandbox copies). */
async function applyReviewChoices(ctx, sb) {
  const choices = ((await query(ctx, 'bau_review_choices?select=review_key,choice,product_slug,reason')) || []).filter((c) => !c.review_key.startsWith('bau-test-'));
  const proc = path.join(sb.shared, 'csv processed');
  const googleFile = path.join(sb.shared, 'csv', 'raw-03b-google-reviews.csv');
  const googleRows = fs.existsSync(googleFile) ? readCsvObjects(googleFile).rows : [];
  return applyChoices({ choices, googleRows, overridesFile: path.join(proc, '15-review-attribution-overrides.csv'), aliasFile: path.join(proc, '16-review-reviewer-aliases.csv') });
}

/** Live products Alan can pick from: visible Squarespace Commerce plus Booking Sheet service pages. */
function productsForChoice(sb) {
  const rows = readCsvObjects(path.join(sb.shared, 'csv', 'raw-01-products-sqsp-export.csv')).rows.filter((r) => r.Title && r['Product URL'] && r.Visible !== 'No');
  const commerce = [...new Map(rows.map((r) => [r['Product URL'], { slug: r['Product URL'], name: r.Title.trim(), page: r['Product Page'] }])).values()];
  return mergeChoiceProducts(commerce);
}

/** One actionable Needs Alan card per held review (+ simulated ones in a dry test run). */
function heldReviewCards(ctx, sb) {
  const pendingFile = path.join(sb.shared, 'csv processed', '03b-google-pending-alan-review.csv');
  const pending = fs.existsSync(pendingFile) ? readCsvObjects(pendingFile).rows : [];
  const report = readJson(path.join(sb.shared, 'outputs', 'reports', 'shadow-review-matcher-LATEST.json'), { results: [] });
  const products = productsForChoice(sb);
  const sim = ctx.mode === 'dry' ? simulatedHeld(Number(ctx.simulateHeld || 0), products) : [];
  return { items: [...heldItems(pending, report.results || []), ...sim], real: pending.length, products };
}

/** Shadow matcher (report only): before/after adding Squarespace orders, from its report in the sandbox. */
function shadowSummary(sb) {
  const file = path.join(sb.shared, 'outputs', 'reports', 'shadow-review-matcher-LATEST.json');
  if (!fs.existsSync(file)) return null;
  const s = JSON.parse(fs.readFileSync(file, 'utf8')).summary || {};
  const bt = (k) => s.backtest?.[k] || {};
  const fmt = (t) => `${t.agree || 0} agree / ${t.held || 0} held / ${t.disagree || 0} disagree`;
  return { summary: s, line: `Review matcher (shadow, report only): back-test on ${s.backtest?.decisions || 0} of Alan's decisions — before orders ${fmt(bt('before'))}; with orders ${fmt(bt('after'))}.` };
}

// ---------- 5. product schema ----------
async function productSchema(ctx) {
  ensureDry(ctx);
  const sb = buildSandbox(ctx);
  const clean = await sh('python', ['clean-products-csv.py'], { cwd: sb.scripts, env: PY_ENV });
  if (clean.code !== 0) return { notes: [problem(`Product clean-up failed: ${tail(clean.stdout + clean.stderr)}`, 'resume the run')] };
  const out07 = path.join(sb.shared, 'csv', '07-product-schema-with-review-ratings.csv');
  const gen = await sh('python', ['generate-product-schema.py', '--write-07', out07], { cwd: sb.scripts, env: PY_ENV });
  if (gen.code !== 0) return { notes: [problem(`Product schema generator failed: ${tail(gen.stdout + gen.stderr)}`, 'resume the run')] };
  const dates = await sh('python', ['check-review-dates.py'], { cwd: sb.scripts, env: PY_ENV });
  const homes = await sh('python', ['check-product-review-homes.py'], { cwd: sb.scripts, env: PY_ENV });
  const num = (re) => Number((gen.stdout.match(re) || [])[1] || 0);
  const d07 = productDiff07(sb, out07);
  const counts = { faq_files: num(/Product FAQ files generated: (\d+)/), faq_unknown: num(/FAQ unknown[^:]*: (\d+)/), rows_07: lines(out07),
    review_dates: dates.code === 0 ? 'pass' : 'fail', review_homes: homes.code === 0 ? 'pass' : 'fail',
    diff_07: { changed: d07.changed, added: d07.added, removed: d07.removed, unchanged: d07.unchanged, duplicates: d07.duplicates, unexplained: d07.unexplained, fields: d07.tally } };
  if (counts.faq_unknown) record429();
  return { counts, notes: productNotes(ctx, counts, d07, [dates.code && 'review dates', homes.code && 'review homes'].filter(Boolean)),
    needsAlan: counts.faq_unknown ? [{ kind: 'faq_unknown_after_retry', count: counts.faq_unknown, file: 'outputs/schema/products/faq-fetch-status.json' }] : [],
    plain: `${verb(ctx, 'Would generate', 'Generated')} product schema for ${d07.new_rows} products and the chat product file (07): ${d07.changed} products changed since the live 07, every change explained.`,
    details: d07.products.map((p) => `${p.product}: ${p.change === 'changed' ? p.changes.map((c) => `${c.what} ${c.live} → ${c.new} (${c.why || 'UNEXPLAINED'})`).join('; ') : p.change}`),
    outputs: [`${sb.shared}/outputs/schema/products (sandbox)`, `${out07} (sandbox)`, path.join(sb.root, '07-diff.json')] };
}

/** Squarespace created date per product slug (the Commerce API cache the run fetched) — the source of offer validFrom. */
export function productCreatedDates(feedsDir) {
  const file = path.join(feedsDir, 'commerce-api-products-v2.json');
  if (!fs.existsSync(file)) return new Map();
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const products = Array.isArray(data) ? data : (data.products || data.result || []);
  return new Map(products.filter((p) => p.urlSlug && p.createdOn).map((p) => [p.urlSlug, String(p.createdOn).slice(0, 10)]));
}

/** P11: the new 07 against the live 07, per product, each change tied to its source (Squarespace now / the published 04). */
function productDiff07(sb, out07) {
  const pick = (rel) => [path.join(sb.shared, rel), `${SHARED}/${rel}`].find((p) => fs.existsSync(p));
  const rows04 = readCsvObjects(pick('csv processed/04 – alanranger_product_schema_FINAL_WITH_REVIEW_RATINGS.csv')).rows;
  const d = diff07(readCsvObjects(`${SHARED}/csv/07-product-schema-with-review-ratings.csv`).rows, readCsvObjects(out07).rows,
    readCsvObjects(pick('csv/raw-01-products-sqsp-export.csv')).rows, rows04, productCreatedDates(path.join(sb.root, 'feeds')));
  fs.writeFileSync(path.join(sb.root, '07-diff.json'), JSON.stringify(d, null, 2));
  return d;
}

function productNotes(ctx, counts, d07, failedGuards) {
  const notes = failedGuards.map((g) => problem(`The ${g} guard failed`, 'tell Claude; nothing is published'));
  if (d07.duplicates) notes.push(problem(`${d07.duplicates} duplicate products in the new 07`, 'tell Claude'));
  if (d07.unexplained) notes.push(check(`${d07.unexplained} product schema changes have no matching source`, 'look at the UNEXPLAINED lines in Details'));
  if (counts.faq_unknown) notes.push(check(`${counts.faq_unknown} product FAQs could not be read after one paced retry, so the live FAQ was kept`, 'check those product pages load'));
  if (d07.changed) notes.push(info(`${plural(d07.changed, 'product')} ${verb(ctx, 'would get', 'got')} updated schema (prices, dates, titles and review totals now on Squarespace and in the reviews).`));
  return notes;
}

// ---------- 6 / 7 / 9. Schema Tools app generators via scripts/app-cli.mjs (same functions, output into the sandbox) ----------
const APP_GENERATOR_NAME = { 'event-posts': 'Event posts generator', 'event-index': 'Event index generator', 'blog-index': 'Blog index generator', landings: 'Landing pages generator' };
function appCliArgs(command, sb, out) {
  const args = ['scripts/app-cli.mjs', command, '--out', out, '--csv', path.join(sb.shared, 'csv')];
  const processed = path.join(sb.shared, 'csv processed');
  const mappings = path.join(processed, '05-event-product-mappings-latest.csv');
  if (command === 'event-index') return [...args, '--mappings', mappings, '--processed', processed];
  // Selling landing pages: offers from this run's products (D), ratings from its review file (C) — Claude/Alan 3 Nov (10).
  if (command === 'landings') return [...args, '--products', path.join(sb.shared, 'outputs', 'schema', 'products'), '--reviews', path.join(processed, '03 – combined_product_reviews.csv')];
  return command === 'event-posts' ? [...args, '--mappings', mappings] : args;
}

/** Landing selling report → notes: carried-forward fields are a check (may be stale), live sources are listed. */
export function sellingNotes(report) {
  const rows = Object.values(report || {}).flat();
  const carried = rows.filter((r) => /carried forward|missing/.test(r.source));
  const notes = carried.length ? [check(`check — carried forward (may be stale): ${carried.map((r) => `${r.page} ${r.field}`).join('; ')}`, 'find the live source for these fields; tell Claude')] : [];
  return { notes, details: rows.map((r) => `selling: ${r.page} ${r.field} = ${r.source}`), carried: carried.length };
}

/** Files a generator step changed against alanranger-schema (the publish set for its stage). */
export const changedFiles = (diff) => [...new Set([...diff.differing.map((d) => String(d.file || d).split(' — ')[0]), ...diff.new_files])];

/** What the events read from other stages' live publishes: [stage, what, where it comes from when published]. */
const EVENT_READS = [['B', 'event-product links (05)', "live B's export"], ['D', 'reviews (04)', "D's live publish"]];

/**
 * Where the events took their product links and review sets from: this run's own stage, that stage's latest live
 * publish (seeded), or otherwise a copy that may be out of date (a check: new events unlinked, replies missing).
 */
export function eventInputSources(ctx) {
  const seeded = readJson(path.join(sandboxFor(ctx).root, SEEDED_FILE), []);
  const lines = []; const notes = [];
  for (const [stage, what, live] of EVENT_READS) {
    const seed = seeded.find((s) => s.stage === stage && s.published);
    if (!ctx.stages || ctx.stages.includes(stage)) lines.push(`${what} from: this run's stage ${stage}`);
    else if (seed) lines.push(`${what} from: ${live} (run ${String(seed.run_id).slice(0, 8)})`);
    else {
      lines.push(`${what} from: a copy that may be out of date`);
      notes.push(check(`Events took their ${what} from a copy that may be out of date, not ${live} (none found)`, `publish stage ${stage} live, then click 1. Build & check on stage E again`));
    }
  }
  return { lines, notes };
}

/** Event Index: per file, events listed, past-dated events dropped and whether the hosted file would change. */
function eventIndexReport(ctx, out, report, diff) {
  const runs = JSON.parse(report.log || '[]');
  const changed = new Set(changedFiles(diff));
  const counts = Object.fromEntries(runs.map((r) => [r.file, `${r.events_listed} events listed, ${r.past_dated_dropped} past-dated dropped${r.other_not_listed ? `, ${r.other_not_listed} other not listed` : ''}, ${changed.has(r.file) ? 'changed' : 'unchanged'}`]));
  const listed = runs.reduce((n, r) => n + (r.events_listed || 0), 0);
  const notes = runs.length === 2 ? [] : [problem('The Event Index did not produce both list files', 'resume the run; tell Claude if it fails again')];
  if (changed.size) notes.push(info(`${plural(changed.size, 'event list file')} changed (events added or past events dropped); ${verb(ctx, 'they would be published in this stage', 'published in this stage')}.`));
  const inputs = eventInputSources(ctx);
  notes.push(...inputs.notes);
  return { counts: { ...counts, would_change: changed.size, seconds: report.seconds, inputs_from: inputs.lines }, notes,
    plain: `${verb(ctx, 'Would rebuild', 'Rebuilt')} the lessons and workshops event lists: ${listed} upcoming events listed.`,
    details: [...Object.entries(counts).map(([f, v]) => `${f}: ${v}`), ...inputs.lines], outputs: [`${out} (sandbox)`, path.join(out, 'compare.json')] };
}

/** P5: landings were report-only in LIVE until the difference list was approved (Claude, batch 5: switched on). */
export const LANDINGS_REPORT_ONLY = false;

/** Landings: every difference against the hosted files, tied to its live source (scripts/landing-diff-explain.mjs). */
async function landingsReport(ctx, out, report, diff, reportOnly) {
  const file = path.join(out, 'landing-diff-explain.json');
  const r = await sh('node', ['scripts/landing-diff-explain.mjs', out, '--json', file], { cwd: SCHEMA_TOOLS });
  if (r.code !== 0) return { notes: [problem(`Landing difference check failed: ${tail(r.stderr || r.stdout)}`, 'resume the run')] };
  const ex = JSON.parse(fs.readFileSync(file, 'utf8'));
  const lines = ex.rows.filter((row) => row.notes.length).map((row) => `${row.file}: ${row.notes.join(' | ')}`);
  const rated = ex.businessRatingFiles || [];
  if (rated.length) return { notes: [problem(`A business rating is on landing files (P23): ${rated.join(', ')}`, 'tell Claude; nothing is published')], outputs: [file] };
  const notes = ex.unexplained.length ? [check(`${ex.unexplained.length} landing page differences have no live source`, 'look at the Details; tell Claude')] : [];
  if (lines.length) notes.push(info(`${lines.length} of ${ex.files} landing pages changed, each explained by what is live on the site now; ${verb(ctx, 'they would be published in this stage', 'published in this stage')}.`));
  const selling = sellingNotes(readJson(path.join(out, 'alan-shared-resources', 'outputs', 'schema', 'landings', 'landing-selling-report.json'), {}));
  notes.push(...selling.notes);
  lines.push(...selling.details);
  const reviews = await landingReviewNotes(path.join(out, 'alanranger-schema'), { ua: SITE_UA, check });
  notes.push(...reviews.notes);
  return { notes,
    counts: { live_mode: reportOnly ? 'report-only (P5)' : 'live', compared: ex.files, landing_files: ex.landingFilesGenerated, would_change: changedFiles(diff).length,
      review_pages_checked: reviews.checked,
      business_rating_nodes: 0, unexplained: ex.unexplained.length, files_written: report.files_written, seconds: report.seconds },
    plain: `${verb(ctx, 'Would rebuild', 'Rebuilt')} schema for ${ex.landingFilesGenerated} landing and service pages from what is live on the site; no business rating anywhere.`,
    details: lines, outputs: [`${out} (sandbox)`, file, path.join(out, 'compare.json')] };
}

const APP_LABEL = { 'event-posts': ['event pages and hub FAQs', 'event'], 'blog-index': ['the blog index', 'blog index'] };

async function runAppCli(command, sb) {
  const out = path.join(sb.root, 'app-cli', command);
  const run = await sh('node', appCliArgs(command, sb, out), { cwd: SCHEMA_TOOLS, env: { ALAN_SITE_GAP_SECONDS: '2' }, timeoutMs: 30 * 60 * 1000 });
  if (run.code !== 0) return { out, failure: scriptFailure(APP_GENERATOR_NAME[command] || `${command} generator`, run) };
  const cmp = await sh('node', ['scripts/app-cli-compare.mjs', out, '--ignore-run-dates'], { cwd: SCHEMA_TOOLS });
  const diff = parseCompare(cmp.stdout) || { ...EMPTY_COMPARE, compared: 0, identical: 0 };
  fs.writeFileSync(path.join(out, 'compare.json'), JSON.stringify(diff, null, 2));
  return { out, diff, report: JSON.parse(fs.readFileSync(path.join(out, 'app-cli-report.json'), 'utf8')) };
}

/** Event Posts output lists events blocked for £0 (no mapping price) — those get no per-page file. */
function blockedEventNotes(log) {
  const text = String(log || '');
  const n = Number((text.match(/Events blocked \(no price found\):\s*(\d+)/) || [])[1] || 0);
  if (!n) return { notes: [], blocked: 0 };
  const sample = [...text.matchAll(/^\s*-\s+(.+?)\s+—\s+(https?:\/\/\S+)/gm)].slice(0, 5).map((m) => `${m[1]} (${m[2]})`);
  return {
    blocked: n,
    notes: [check(`${n} event(s) blocked (no price found) — no event-page schema written. Usually the 05 mappings still have old event URLs after a rename.`,
      're-run stage B so 05 matches the current event CSVs, then re-run stage E')],
    details: sample.map((s) => `blocked £0: ${s}`)
  };
}

const appCliStep = (command) => async (ctx) => {
  ensureDry(ctx);
  const sb = buildSandbox(ctx);
  const { out, diff, report, failure } = await runAppCli(command, sb);
  if (failure) return { notes: [problem(failure.plain, failure.todo)], details: failure.details };
  const reportOnly = command === 'landings' && LANDINGS_REPORT_ONLY;
  if (command === 'landings') return landingsReport(ctx, out, report, diff, reportOnly);
  if (command === 'event-index') return eventIndexReport(ctx, out, report, diff);
  const changed = changedFiles(diff);
  const [what, kind] = APP_LABEL[command];
  const blocked = command === 'event-posts' ? blockedEventNotes(report.log) : { notes: [], blocked: 0, details: [] };
  const notes = [
    ...(changed.length ? [info(`${plural(changed.length, `${kind} file`)} changed since the last publish (events or posts changed on the site); ${verb(ctx, 'they would be published in this stage', 'published in this stage')}.`)] : []),
    ...blocked.notes
  ];
  return { counts: { files_written: report.files_written, compared: diff.compared, byte_identical: diff.identical, identical_except_run_dates: diff.identical_except_run_dates || 0, would_change: changed.length, blocked_no_price: blocked.blocked || 0, seconds: report.seconds },
    notes,
    plain: `${verb(ctx, 'Would generate', 'Generated')} ${what} with the Schema Tools app's own generator: ${plural(report.files_written, 'file')}, ${changed.length} changed${blocked.blocked ? `, ${blocked.blocked} blocked (no price)` : ''}.`,
    details: [...changed.map((f) => `changed: ${f}`), ...(blocked.details || [])], outputs: [`${out} (sandbox)`, path.join(out, 'compare.json')] };
};

// ---------- 8. blog posts: new or changed only (body-hash gate) ----------
const sha = (s) => crypto.createHash('sha256').update(String(s ?? '')).digest('hex').slice(0, 16);

/** Per post: feed updatedOn, a hash of the feed body and a hash of its 01-blog-posts row (title, tags, image…). */
/**
 * A post body without Squarespace's own platform markup, which changes on every post when Squarespace releases a
 * component (4 Nov: code-block component _1074 → _1080 and new image-lightbox styles flagged all 322 posts as changed):
 * versioned component asset URLs, data-block-css / data-block-scripts, and its generated image-lightbox <style>.
 * Also whitespace (7 Nov: a Squarespace re-render changed only line breaks / indentation on 277 posts) and summary
 * blocks, which list other posts' excerpts and upcoming events rather than this post's own content.
 */
export const blogBodyKey = (body) => String(body || '')
  .replace(/<div class="sqs-block [^"]*summary-v2-block[^"]*"[\s\S]*?(?=<div class="sqs-block |$)/g, '')
  .replace(/<style[^>]*>(?:(?!<\/style>)[\s\S])*?cdk-image-lightbox[\s\S]*?<\/style>/g, '')
  .replace(/\sdata-block-(css|scripts)="[^"]*"/g, '')
  .replace(/https:\/\/definitions\.sqspcdn\.com\/website-component-definition\/[^"'\s&]+/g, '')
  .replace(/\s+/g, ' ')
  .replace(/> </g, '><')
  .trim();
export const BLOG_HASH_VERSION = 3;

export function blogManifest(feedItems, rows01) {
  const meta = new Map(rows01.map((r) => [r['Full Url'], sha(JSON.stringify(r))]));
  return Object.fromEntries(feedItems.map((i) => {
    const url = `https://www.alanranger.com${i.fullUrl}`;
    return [url, { updatedOn: i.updatedOn, bodyHash: sha(blogBodyKey(i.body)), metaHash: meta.get(url) || null }];
  }));
}

/**
 * A post regenerates only when it is new or its body / 01 row hash changed; an updatedOn bump alone is held by the gate.
 * Body hashes from another BLOG_HASH_VERSION can't be compared, so that run treats an updatedOn bump as the body change.
 */
export function postsToRegenerate(current, baseline, { bodyComparable = true } = {}) {
  const bodyChanged = (b, c) => (bodyComparable ? b.bodyHash !== c.bodyHash : b.updatedOn !== c.updatedOn);
  const out = { fresh: [], changed: [], touchedOnly: [] };
  for (const [url, c] of Object.entries(current)) {
    const b = baseline[url];
    if (!b) out.fresh.push(url);
    else if (bodyChanged(b, c) || b.metaHash !== c.metaHash) out.changed.push(url);
    else if (b.updatedOn !== c.updatedOn) out.touchedOnly.push(url);
  }
  return out;
}

/** Dry-run stand-in until the first live run writes blogs-manifest.json: 01 rows from the last export, bodies assumed unchanged. */
function exportBaseline(current) {
  const rows = readCsvObjects(`${SHARED}/csv/01-blog-posts.csv`).rows;
  const meta = new Map(rows.map((r) => [r['Full Url'], sha(JSON.stringify(r))]));
  return Object.fromEntries(Object.entries(current).filter(([url]) => meta.has(url)).map(([url, c]) => [url, { ...c, metaHash: meta.get(url) }]));
}

export function loadBlogBaseline(liveFile, current) {
  if (!fs.existsSync(liveFile)) return { posts: exportBaseline(current), firstRun: true, bodyComparable: true };
  const saved = JSON.parse(fs.readFileSync(liveFile, 'utf8'));
  return { posts: saved.posts || {}, firstRun: false, bodyComparable: saved.hashVersion === BLOG_HASH_VERSION };
}

async function blogPosts(ctx) {
  ensureDry(ctx);
  const sb = buildSandbox(ctx);
  const manifestFile = path.join(sb.shared, 'outputs', 'schema', 'blogs-manifest.json');
  const live = `${SHARED}/outputs/schema/blogs-manifest.json`;
  const feed = JSON.parse(fs.readFileSync(path.join(sb.root, 'feeds', 'blog-on-photography.json'), 'utf8')).items || [];
  const current = blogManifest(feed, readCsvObjects(path.join(sb.shared, 'csv', '01-blog-posts.csv')).rows);
  const base = loadBlogBaseline(live, current);
  const { firstRun } = base;
  const r = postsToRegenerate(current, base.posts, base);
  const list = [...r.fresh, ...r.changed];
  fs.mkdirSync(path.dirname(manifestFile), { recursive: true });
  fs.writeFileSync(manifestFile, JSON.stringify({ generatedAt: new Date().toISOString(), hashVersion: BLOG_HASH_VERSION, posts: current }, null, 2));
  const listFile = path.join(sb.root, 'blog-posts-to-regenerate.csv');
  fs.writeFileSync(listFile, ['url', ...list].join('\n'));
  const regen = list.length ? await regenerateBlogPosts(sb, listFile) : noBlogPostsOutput(sb);
  if (regen.failure) return { notes: [problem(regen.failure.plain, regen.failure.todo)], details: regen.failure.details };
  const empty = await emptyPosts(regen.posts, list, { ua: SITE_UA });
  const gone = deletedPostsPlan(sb, feed);
  fs.writeFileSync(path.join(sb.root, 'blog-deleted-posts.json'), JSON.stringify(gone));
  const slugs = list.filter((u) => !empty.gone.includes(u)).map((u) => u.split('/').pop());
  const notes = [feedsNote(sb.root, { info }), ...emptyPostNotes(empty, list.length, { info, check, problem })].filter(Boolean);
  if (slugs.length) notes.push(info(`${plural(slugs.length, 'blog post')} changed on the site since last month; ${verb(ctx, 'they would be updated', 'they were updated')} (all 6 schema file types each).`));
  const dates = publishDateMismatches(regen.out, feed, slugs);
  if (dates.length) notes.push(check(`datePublished differs from the Squarespace publish date on ${dates.join('; ')}`, 'tell Claude: the generator must use the post\'s Squarespace publish date'));
  notes.push(...gone.plan.remove.map((s) => info(`Deleted post ${s}: its schema files ${verb(ctx, 'would be removed', 'were removed')} (no longer in the sitemap or feed).`)));
  return { counts: { posts: feed.length, new: r.fresh.length, changed: r.changed.length, updated_on_only_held_by_gate: r.touchedOnly.length,
    would_regenerate: list.length, regenerate_scope: 'all 6 file types (_schema, _blogposting, _breadcrumb, _image, _faq / _howto when the page has them)',
    files_per_post: Object.fromEntries(regen.posts.map((p) => [p.slug, `${p.files.length} files${p.removed_stale.length ? `, stale removed: ${p.removed_stale.join(' ')}` : ''}`])),
    files_changed: regen.changed.length, deleted_posts: gone.slugs.length, baseline: firstRun ? 'last 01 export (no blogs-manifest.json yet)' : 'blogs-manifest.json' },
    notes, plain: blogPostsPlain(ctx, slugs, empty.gone.length),
    details: [`${r.touchedOnly.length} posts only had their "updated" date bumped (held by the body check)`, `baseline: ${firstRun ? 'last 01 export (blogs-manifest.json is written by the first live run)' : 'blogs-manifest.json'}`,
      ...(base.bodyComparable ? [] : ['the saved fingerprints are from an older version of the body check, so this run used the Squarespace "updated" date instead; the next live run saves new ones']),
      ...regen.posts.map((p) => `${p.slug}: ${p.files.join(', ')}`)],
    needsAlan: gone.plan.needsAlan.length ? [{ kind: 'deleted_blog_posts_over_limit', count: gone.plan.needsAlan.length, file: gone.plan.needsAlan.join('; ') }] : [],
    outputs: [`${manifestFile} (sandbox)`, listFile, regen.out].filter(Boolean) };
}

function blogPostsPlain(ctx, slugs, goneCount) {
  if (slugs.length) return `${verb(ctx, 'Would update', 'Updated')} ${plural(slugs.length, 'changed blog post')} (all 6 file types each) with the Blog Posts tab's own generator: ${slugs.join(', ')}.`;
  if (goneCount) return `Nothing to regenerate: ${goneCountText(goneCount)} on the site.`;
  return 'No blog posts changed since last month.';
}

/** Claude 3 Nov (6.3): datePublished / dateCreated = the post's Squarespace publish day (feed publishOn), on every regenerated post. */
export function publishDateMismatches(outDir, feed, slugs) {
  const bad = [];
  for (const slug of slugs) {
    const item = feed.find((i) => i.urlId === slug);
    const file = outDir && path.join(outDir, 'alanranger-schema', `${slug}_blogposting.json`);
    if (!item?.publishOn || !file || !fs.existsSync(file)) continue;
    const want = new Date(Number(item.publishOn)).toISOString().slice(0, 10);
    const bp = JSON.parse(fs.readFileSync(file, 'utf8'));
    const got = [bp.datePublished, bp.dateCreated].map((d) => String(d || '').slice(0, 10));
    if (got.some((d) => d !== want)) bad.push(`${slug} (${got.join(' / ')} vs Squarespace ${want})`);
  }
  return bad;
}

/** No changed posts: an empty app-cli/blog-posts output, because later stages seed that folder from F's checked build. */
function noBlogPostsOutput(sb) {
  const out = path.join(sb.root, 'app-cli', 'blog-posts');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'compare.json'), JSON.stringify({ differing: [], new_files: [] }, null, 2));
  return { error: null, out, posts: [], changed: [] };
}

/** Changed posts through app-cli blog-posts (the Blog Posts tab's own single-URL generator) into the sandbox. */
async function regenerateBlogPosts(sb, listFile) {
  const out = path.join(sb.root, 'app-cli', 'blog-posts');
  const run = await sh('node', ['scripts/app-cli.mjs', 'blog-posts', '--out', out, '--list', listFile], { cwd: SCHEMA_TOOLS, env: { ALAN_SITE_GAP_SECONDS: '2' }, timeoutMs: 30 * 60 * 1000 });
  if (run.code !== 0) return { failure: scriptFailure('Blog posts generator', run) };
  const report = JSON.parse(fs.readFileSync(path.join(out, 'app-cli-report.json'), 'utf8'));
  const cmp = await sh('node', ['scripts/app-cli-compare.mjs', out, '--ignore-run-dates'], { cwd: SCHEMA_TOOLS });
  const diff = parseCompare(cmp.stdout) || EMPTY_COMPARE;
  fs.writeFileSync(path.join(out, 'compare.json'), JSON.stringify(diff, null, 2));
  return { error: null, out, posts: JSON.parse(report.log || '[]'), changed: changedFiles(diff) };
}

/** Posts with files in the schema repo that are in neither the blog feed nor the sitemap (live: max 5 removed per run). */
function deletedPostsPlan(sb, feed) {
  const repoFiles = fs.readdirSync(`${SCHEMA_TOOLS}/alanranger-schema`);
  const sitemap = fs.readFileSync(path.join(sb.root, 'feeds', 'sitemap.xml'), 'utf8');
  const sitemapSlugs = [...sitemap.matchAll(/\/blog-on-photography\/([^<\s/]+)<\/loc>/g)].map((m) => m[1]);
  const slugs = deletedBlogPosts(repoFiles, feed.map((i) => i.urlId), sitemapSlugs);
  return { slugs, plan: planDeletedPostCleanup(slugs) };
}

// ---------- publish (per stage: only that stage's files; dry = what would be published, live = promote the dry run) ----------
export const REPO = `${SCHEMA_TOOLS}/alanranger-schema`;
/** The schema repo for this run (the proof points it at a throwaway clone; real runs use REPO). */
const repoOf = (ctx) => ctx.schemaRepo || REPO;
const readJson = (file, fallback) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback);
const compareOf = (sb, command) => changedFiles(readJson(path.join(sb.root, 'app-cli', command, 'compare.json'), { differing: [], new_files: [] }));

const normText = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

/** Product keep-set from a shared-resources tree (04 filenames + optional products-manifest). */
export function productKeepSet(sharedRoot, { requireFilesIn } = {}) {
  const final04 = path.join(sharedRoot, 'csv processed', '04 – alanranger_product_schema_FINAL_WITH_REVIEW_RATINGS.csv');
  if (!fs.existsSync(final04)) return new Set();
  const keep = new Set([...new Set([...fs.readFileSync(final04, 'utf8').matchAll(/[\w-]+_schema\.json/g)].map((m) => m[0]))]
    .flatMap((f) => [f, f.replace('_schema.json', '_faq.json')]));
  if (requireFilesIn) {
    for (const f of [...keep]) if (!fs.existsSync(path.join(requireFilesIn, f))) keep.delete(f);
  }
  try {
    const m = JSON.parse(fs.readFileSync(path.join(requireFilesIn || path.join(sharedRoot, 'outputs', 'schema', 'products'), 'products-manifest.json'), 'utf8'));
    for (const e of m.entries || []) [e.schemaFileName, e.faqFileName].filter(Boolean).forEach((f) => keep.add(f));
  } catch { /* no manifest yet */ }
  return keep;
}

/** Event keep-set from an events-manifest.json (+ hub FAQ files). */
export function eventKeepSet(manifestPath) {
  const keep = new Set(['beginners-photography-lessons_faq.json', 'photographic-workshops-near-me_faq.json', 'events-manifest.json']);
  try {
    const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    for (const e of m.entries || []) [e.schemaFileName, e.faqFileName].filter(Boolean).forEach((f) => keep.add(f));
  } catch { /* missing manifest */ }
  return keep;
}

/** Filenames D would write for the current Squarespace titles, or null when that export is not in this tree. */
export function liveProductSchemaNames(sharedRoot) {
  const file = path.join(sharedRoot, 'csv', 'raw-01-products-sqsp-export.csv');
  if (!fs.existsSync(file)) return null;
  return productSchemaNamesFromTitles(readCsvObjects(file).rows.map((r) => r.Title).filter(Boolean));
}

/** A file named for a current product stays, even when a stale 04 would call it an orphan. */
export function protectLiveProductFiles(remove, names) {
  if (!names) return remove;
  return remove.filter((f) => {
    const schema = f.endsWith('_faq.json') ? f.replace(/_faq\.json$/, '_schema.json') : f;
    return !names.has(schema);
  });
}

/** D: product *_schema.json / *_faq.json named in the new 04 that differ from the schema repo; retire renamed leftovers. */
export function productPublishSet(sb, repo = REPO) {
  const src = path.join(sb.shared, 'outputs', 'schema', 'products');
  const keep = productKeepSet(sb.shared, { requireFilesIn: src });
  const publish = [...keep].filter((f) => !fs.existsSync(path.join(repo, f)) || normText(path.join(src, f)) !== normText(path.join(repo, f)));
  const remove = fs.readdirSync(repo)
    .filter((n) => n.endsWith('_schema.json') && !n.endsWith('_event_schema.json') && !n.endsWith('_landing_schema.json'))
    .filter((n) => isLikelyProductSchemaJson(path.join(repo, n)) && !keep.has(n))
    .flatMap((n) => [n, n.replace(/_schema\.json$/, '_faq.json')].filter((f) => fs.existsSync(path.join(repo, f)) && !keep.has(f)));
  return { publish, remove: protectLiveProductFiles([...new Set(remove)], liveProductSchemaNames(sb.shared)) };
}

const productPageId = (file) => {
  try {
    const nodes = JSON.parse(fs.readFileSync(file, 'utf8'))['@graph'] || [];
    const hit = nodes.find((n) => [].concat(n?.['@type']).includes('Product') && (n.url || n['@id']));
    return hit ? String(hit.url || hit['@id']).split('#')[0] : null;
  } catch { return null; }
};

/** Old product filename retired because the fresh file for the same product page has a new name. */
export function productRenameNotes(srcDir, repo, publish, remove) {
  const published = publish.filter((f) => f.endsWith('_schema.json')).map((f) => ({ f, id: productPageId(path.join(srcDir, f)) })).filter((x) => x.id);
  return remove.filter((f) => f.endsWith('_schema.json')).flatMap((f) => {
    const id = productPageId(path.join(repo, f));
    const to = published.find((p) => p.id === id);
    return to ? [`removed (explained: renamed to ${to.f}): ${f}`] : [];
  });
}

/** E: changed event-posts + event-index files; retire event schemas no longer in the new events-manifest. */
export function eventPublishSet(sb, repo = REPO) {
  const publish = [...compareOf(sb, 'event-posts'), ...compareOf(sb, 'event-index')];
  const manifestPath = path.join(appOut(sb, 'event-posts'), 'events-manifest.json');
  if (!fs.existsSync(manifestPath)) return { publish, remove: [] };
  const keep = eventKeepSet(manifestPath);
  const remove = fs.readdirSync(repo)
    .filter((n) => n.endsWith('_event_schema.json') || n.endsWith('_event_faq.json'))
    .filter((n) => !keep.has(n) && fs.existsSync(path.join(repo, n)));
  return { publish, remove };
}
const BLOG_SUFFIXES = ['_schema.json', '_blogposting.json', '_breadcrumb.json', '_image.json', '_faq.json', '_howto.json'];
/** F: blog index + changed post files (+ blog-files.json when it changes), and the files of deleted posts (removed). */
export function blogPublishSet(sb, repo = REPO) {
  const gone = readJson(path.join(sb.root, 'blog-deleted-posts.json'), { plan: { remove: [] } });
  const remove = gone.plan.remove.flatMap((slug) => BLOG_SUFFIXES.map((s) => `${slug}${s}`)).filter((f) => fs.existsSync(path.join(repo, f)));
  const publish = [...compareOf(sb, 'blog-index'), ...compareOf(sb, 'blog-posts')];
  const manifest = writeBlogFilesManifest(sb, repo, publish, remove);
  return { publish: manifest ? [...publish, manifest] : publish, remove };
}

export const BLOG_FILES = 'blog-files.json';

/** Which posts have the optional _howto / _faq files, so the blog loader requests only files that exist. */
export function blogFilesManifest(names) {
  const posts = new Set(names.filter((n) => n.endsWith('_blogposting.json')).map((n) => n.slice(0, -'_blogposting.json'.length)));
  const pick = (suffix) => [...new Set(names.filter((n) => n.endsWith(suffix)).map((n) => n.slice(0, -suffix.length)))]
    .filter((s) => posts.has(s)).sort();
  return { howto: pick('_howto.json'), faq: pick('_faq.json') };
}

/** Written into the blog-index output from the repo as it will be after this publish; returns its name when it changed. */
function writeBlogFilesManifest(sb, repo, publish, remove) {
  const names = new Set([...fs.readdirSync(repo), ...publish.map((f) => path.basename(f))]);
  remove.forEach((f) => names.delete(path.basename(f)));
  const body = `${JSON.stringify(blogFilesManifest([...names]), null, 1)}\n`;
  const out = path.join(appOut(sb, 'blog-index'), BLOG_FILES);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, body);
  const current = path.join(repo, BLOG_FILES);
  return fs.existsSync(current) && fs.readFileSync(current, 'utf8') === body ? null : BLOG_FILES;
}
const appOut = (sb, command) => path.join(sb.root, 'app-cli', command, 'alanranger-schema');
/** Publish sets per stage: each lists only its own generators' files; `sources` = where those files sit in the sandbox. */
export const PUBLISH = {
  publish_products: { stage: 'D', set: productPublishSet, sources: (sb) => [path.join(sb.shared, 'outputs', 'schema', 'products')], sample: 'products-manifest.json', what: 'product',
    // Fresh 04 from this check, not the previously published 04 (a rename must retire the old filename).
    liveKeep: (sb) => productKeepSet(sb.shared, { requireFilesIn: path.join(sb.shared, 'outputs', 'schema', 'products') }) },
  publish_events: { stage: 'E', set: eventPublishSet,
    sources: (sb) => [appOut(sb, 'event-posts'), appOut(sb, 'event-index')], sample: 'events-manifest.json', what: 'event',
    liveKeep: (sb) => eventKeepSet(path.join(appOut(sb, 'event-posts'), 'events-manifest.json')) },
  publish_blogs: { stage: 'F', set: blogPublishSet, sources: (sb) => [appOut(sb, 'blog-index'), appOut(sb, 'blog-posts')], sample: 'blog-schema.json', what: 'blog',
    before: (ctx) => blogBaselineBlocked(ctx), after: (sb, ctx) => blogManifestAfterPublish(sb, ctx) },
  publish_landings: { stage: 'G', set: (sb) => ({ publish: [...compareOf(sb, 'landings'), ...compareOf(sb, 'blocks-css')], remove: [] }),
    sources: (sb) => [appOut(sb, 'landings'), appOut(sb, 'blocks-css')], sample: 'landings-manifest.json', what: 'landing page' }
};

// ---------- G: the hosted code-block stylesheet (Alan 4 Nov) ----------
const BLOCKS_FILES = ['styles/blocks.css', 'styles/blocks-sources.json', 'styles/blocks-manifest.json'];
const sameText = (a, b) => fs.existsSync(a) && fs.existsSync(b) && fs.readFileSync(a, 'utf8') === fs.readFileSync(b, 'utf8');

/** Rebuilds styles/blocks.css from every page's code blocks into the sandbox; the files that differ are published with G. */
async function blocksCss(ctx) {
  ensureDry(ctx);
  const sb = buildSandbox(ctx);
  const out = appOut(sb, 'blocks-css');
  const { buildBlocksCss } = await import(pathToFileURL(`${SCHEMA_TOOLS}/scripts/blocks-css/build-blocks-css.mjs`).href);
  const r = await buildBlocksCss({ out, previous: REPO, envFile: `${WEB}/apps-dashboard/.env.local`, onProgress: ctx.progress });
  const differing = BLOCKS_FILES.filter((f) => fs.existsSync(path.join(REPO, f)) && !sameText(path.join(out, f), path.join(REPO, f)));
  const newFiles = BLOCKS_FILES.filter((f) => !fs.existsSync(path.join(REPO, f)));
  fs.writeFileSync(path.join(sb.root, 'app-cli', 'blocks-css', 'compare.json'), JSON.stringify({ differing, new_files: newFiles }, null, 1));
  const changed = [...differing, ...newFiles];
  const notes = [info(`${plural(r.blocks_in_file, 'code block')} on ${plural(r.pages_in_file, 'page')} in the stylesheet (${Math.round(r.gzip_bytes / 1024)} KB gzipped); ${changed.length ? `${verb(ctx, 'it would be published', 'published')} with this stage` : 'unchanged since the last publish'}.`)];
  const pagesOf = (list) => [...new Set(list.map((d) => d.key.split('|')[0].replace('https://www.alanranger.com', '')))].join(', ');
  if (r.damaged_fixed.length) notes.push(info(`${plural(r.damaged_fixed.length, 'code block')} with rules blanked by Squarespace restored in the stylesheet: ${pagesOf(r.damaged_fixed)}.`));
  if (r.unconfirmed.length) notes.push(check(`${plural(r.unconfirmed.length, 'damaged code block')} with no confirmed source (left as it is live): ${pagesOf(r.unconfirmed)}.`, 'ask Claude to confirm the block\'s CSS from its paste file, then re-run stage G'));
  return { counts: { blocks_in_file: r.blocks_in_file, pages_in_file: r.pages_in_file, bytes: r.bytes, gzip_bytes: r.gzip_bytes, damaged_fixed: r.damaged_fixed.length, unconfirmed: r.unconfirmed.length, would_change: changed.length },
    notes, plain: `${verb(ctx, 'Would rebuild', 'Rebuilt')} the code-block stylesheet: ${plural(r.blocks_in_file, 'block')}, ${changed.length ? `${changed.length} file(s) changed` : 'no change'}.`,
    details: changed.map((f) => `changed: ${f}`), outputs: [`${out} (sandbox)`] };
}

const BLOG_BASELINE = 'outputs/schema/blogs-manifest.json';
const baselineRepo = (ctx) => ctx.sharedRepo || ctx.sharedRoot || SHARED;

/** F live, before anything is published: the blog baseline must have no uncommitted changes (it is committed after the publish). */
const blogBaselineBlocked = (ctx) => blockedByChanges(baselineRepo(ctx), [BLOG_BASELINE], 'F');

/** F live: the dry run's blogs-manifest.json becomes next month's baseline, as its own commit in alan-shared-resources (Undo reverses it). */
function blogManifestAfterPublish(sb, ctx) {
  const next = path.join(sb.shared, ...BLOG_BASELINE.split('/'));
  if (!fs.existsSync(next)) return { manifest: 'none in the dry run' };
  const r = publishSharedFile(baselineRepo(ctx), BLOG_BASELINE, next,
    `BAU F live: blog baseline for next month (run ${String(ctx.runId).slice(0, 8)}, checked build ${String(ctx.promote?.run_id).slice(0, 8)})`);
  return { manifest: BLOG_BASELINE, manifest_commit: r.commit, manifest_unchanged: !!r.unchanged };
}

const publishStep = (id) => async (ctx) => {
  const def = PUBLISH[id];
  const sb = buildSandbox(ctx);
  const repo = repoOf(ctx);
  const set = def.set(sb, repo);
  const removals = await publishRemovals(def, sb, ctx, set.publish, repo);
  if (ctx.mode === 'live') return livePublish(def, sb, ctx, { ...set, removals, repo });
  const { publish, remove } = set;
  const srcDir = def.sources(sb)[0];
  const renamed = def.stage === 'D' ? productRenameNotes(srcDir, repo, publish, remove) : [];
  const cdn = await fetch(`https://schema.alanranger.com/${def.sample}?t=${Date.now()}`).then((r) => r.status).catch(() => 0);
  const notes = cdn === 200 ? [] : [check(`The schema CDN sample (${def.sample}) returned ${cdn}`, 'open schema.alanranger.com; resume the run when it answers')];
  const total = publish.length + remove.length;
  if (total) notes.push(info(`${verb(ctx, 'Would publish', 'Published')} ${plural(publish.length, `${def.what} file`)}${remove.length ? ` and ${verb(ctx, 'would remove', 'removed')} ${remove.length}` : ''} in the schema repo (this stage's files only).`));
  notes.push(...removalNotes(def, removals));
  return { counts: { files: publish, removed: remove, publish_count: publish.length, remove_count: remove.length, cdn_sample: `${def.sample} ${cdn}`, commit: null, ...removalCounts(removals) },
    notes, plain: total ? `${verb(ctx, 'Would publish', 'Published')} ${plural(total, 'file')} for stage ${def.stage}, then check the CDN and a sample page.` : `Nothing to publish for stage ${def.stage}.`,
    details: [...publish.map((f) => `${verb(ctx, 'would publish', 'published')}: ${f}`), ...remove.map((f) => `${verb(ctx, 'would remove', 'removed')}: ${f}`), ...renamed, `CDN sample ${def.sample}: ${cdn}`, ...removalDetails(removals)] };
};

// ---------- 12. export 09 (dry: DB count only) ----------
// The existing 09 export (AI GEO Audit): GET returns the CSV built from the database (read-only; POST would commit).
const EXPORT_09_API = 'https://ai-geo-audit.vercel.app/api/aigeo/export-09-url-target-keywords';

/** Dry: the 09 CSV the database gives now, saved into the sandbox (Live publishes exactly that file). */
async function export09(ctx) {
  const sb = buildSandbox(ctx);
  const res = await fetch(EXPORT_09_API);
  const csv = res.ok ? await res.text() : '';
  if (!csv || /^\s*[{<]/.test(csv)) return { notes: [problem(`The 09 export returned ${res.status} without a CSV`, 'resume the run')] };
  const out = path.join(sb.shared, 'csv', '09-url-target-keywords.csv');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, csv);
  const rows = csvRows(csv);
  return { counts: { csv_09_rows: rows, csv_09_saved_rows: lines(`${SHARED}/csv/09-url-target-keywords.csv`) },
    plain: `Would export the target keywords (09): ${rows} rows from the database (saved file has ${lines(`${SHARED}/csv/09-url-target-keywords.csv`)}).`,
    details: [`09 from ${EXPORT_09_API} (GET, read-only) into the sandbox`], outputs: [`${out} (sandbox)`] };
}

// ---------- 13. ① full audit (Traditional SEO render → broken links), advanced by the */5 trad-seo-render-tick cron ----------
const RENDER_API = 'https://ai-geo-audit.vercel.app/api/aigeo/traditional-seo-render';
const AUDIT_CONFIRM_TRIES = 6;
const AUDIT_CONFIRM_MS = 10 * 1000;

/** The started ① run's row (fault_monitor_runs), retried briefly: proof that it really started. */
async function confirmAuditRun(ctx, runId) {
  for (let i = 0; i < AUDIT_CONFIRM_TRIES; i += 1) {
    const rows = await query(ctx, `fault_monitor_runs?id=eq.${encodeURIComponent(runId)}&select=id,status,started_at,pages_planned`).catch(() => null);
    if (rows?.[0]) return rows[0];
    await new Promise((r) => setTimeout(r, AUDIT_CONFIRM_MS));
  }
  return null;
}

/**
 * Live only: start the full ① run, confirm it has started, and finish (Alan 4 Nov, option 1). ① renders ~14 pages
 * per 5-minute cron slot (~3 h for the site) in the background; the BAU page reads its status from fault_monitor_runs.
 */
async function liveAudit(ctx) {
  const start = await fetch(RENDER_API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'start', source: 'trad_seo' }) }).then((r) => r.json());
  if (!start.ok || !start.run_id) return { status: 'fail', error: `① start: ${start.error || 'no run id returned'}` };
  ctx.progress?.(`① full audit started (run ${String(start.run_id).slice(0, 8)}): confirming`, 0, 0);
  const row = await confirmAuditRun(ctx, start.run_id);
  if (!row) return { status: 'warn', counts: { run_id: start.run_id }, warnings: [`① start returned run ${String(start.run_id).slice(0, 8)} but no fault_monitor_runs row appeared within a minute`] };
  const text = `Full audit ① started (run ${String(start.run_id).slice(0, 8)}). It runs in the background (about 3 h). Results appear in the AI GEO audit app and the Monday brief.`;
  return { status: 'ok', counts: { run_id: start.run_id, run_status: row.status, pages_planned: row.pages_planned ?? null, started_at: row.started_at }, notes: [info(text)], plain: text,
    details: ['AI GEO audit app: https://ai-geo-audit.vercel.app/audit-dashboard.html (Traditional SEO)'] };
}

export const AUDIT_NOT_SELECTED = 'skipped — not selected';

async function audit(ctx) {
  if (ctx.includeAudit === false) {
    return { status: 'skipped', counts: { include_audit: false, info: ['① full audit not selected for this run (Monday ① runs as usual)'] },
      notes: [info(`① full audit ${AUDIT_NOT_SELECTED} for this run (the Monday ① runs as usual).`)], plain: 'Full audit ① not selected for this run.', details: [AUDIT_NOT_SELECTED] };
  }
  const monday = new Date().getUTCDay() === 1;
  const running = await query(ctx, 'fault_monitor_runs?select=id,status&status=in.(running,started)&limit=1');
  const counts = { monday_utc: monday, audit_already_running: running?.length || 0 };
  if (ctx.mode === 'dry') {
    return { status: 'skipped', counts, notes: [info("① is simulated in a check (no requests sent); it runs from Start full audit ①… or on Monday.")], plain: "Would start the full audit ① (simulated only: a check doesn't run the audit).",
      details: [`Live: POST ${RENDER_API} {action:'start', source:'trad_seo'}, then wait on fault_monitor_runs (render, then broken links; the */5 cron advances it)`] };
  }
  if (monday) return { counts, notes: [problem('Never on a Monday: the Monday cron runs ①', 'run ① on another day')] };
  if (counts.audit_already_running) return { counts, notes: [check('① is already running, so it was not started again', 'nothing to do; it finishes on its own')] };
  return liveAudit(ctx);
}

/** Product filenames from 04 plus the live Squarespace titles (the same slug D writes), and blog url ids from 01. */
function producerInputs(ctx) {
  const sb = sandboxFor(ctx);
  const pick = (rel) => [path.join(sb.shared, rel), `${SHARED}/${rel}`].find((p) => fs.existsSync(p));
  const final04 = fs.readFileSync(pick('csv processed/04 – alanranger_product_schema_FINAL_WITH_REVIEW_RATINGS.csv'), 'utf8');
  const schemas = [...new Set([...final04.matchAll(/[\w-]+_schema\.json/g)].map((m) => m[0]))];
  const productFiles = new Set(schemas.flatMap((f) => [f, f.replace('_schema.json', '_faq.json')]));
  const raw = pick('csv/raw-01-products-sqsp-export.csv');
  if (raw) {
    const titles = readCsvObjects(raw).rows.map((r) => r.Title).filter(Boolean);
    for (const name of productSchemaNamesFromTitles(titles)) productFiles.add(name);
  }
  const built = path.join(sb.shared, 'outputs', 'schema', 'products');
  if (fs.existsSync(built)) {
    for (const n of fs.readdirSync(built)) if (n.endsWith('_schema.json') || n.endsWith('_faq.json')) productFiles.add(n);
  }
  const blogSlugs = new Set(readCsvObjects(pick('csv/01-blog-posts.csv')).rows.map((r) => r['Url Id']).filter(Boolean));
  return { productFiles, blogSlugs };
}

function coverageCheck(ctx) {
  const { productFiles, blogSlugs } = producerInputs(ctx);
  const c = coverage(`${SCHEMA_TOOLS}/alanranger-schema`, productFiles, blogSlugs);
  const warnings = [...c.orphans.map((f) => `no producer for ${f}`), ...c.uncoveredTabs.map((t) => `generator tab ${t} produces no file in the repo`)];
  return { c, line: coverageLine(c), warnings };
}

/** Notes per level across the steps (the page shows the same three counts). */
export function levelCounts(notesLists) {
  const all = notesLists.flat();
  return { info: all.filter((n) => n.level === 'info').length, check: all.filter((n) => n.level === 'check').length, problem: all.filter((n) => n.level === 'problem').length };
}

/** Step tally + the three note levels (this summary's own notes included) + the schema repo coverage check. */
async function summary(ctx) {
  const others = ctx.steps.filter((s) => s.step_id !== 'summary');
  const tally = [...others, { status: 'ok' }].reduce((m, s) => ({ ...m, [s.status]: (m[s.status] || 0) + 1 }), {});
  const cov = coverageCheck(ctx);
  const own = [...cov.warnings.map((w) => check(w, 'tell Claude: a schema file has no producer')), info(cov.line)];
  const levels = levelCounts([...others.map((s) => s.notes || []), own]);
  const covered = { line: cov.line, files: cov.c.total, orphans: cov.c.orphans, by_step: cov.c.byStep, tabs: TABS };
  const infoLines = others.flatMap((s) => s.counts?.info || []);
  // This step is still "running" in ctx.steps: record it with the status it finishes with.
  const self = { id: 'summary', status: own.some((n) => n.level === 'check') ? 'warn' : 'ok', counts: {} };
  const steps = [...others.map((s) => ({ id: s.step_id, status: s.status, counts: s.counts })), self];
  await ctx.store?.updateRun?.(ctx.runId, { summary: { tally, levels, info: infoLines, coverage: covered, steps } });
  const needs = levels.problem ? `${plural(levels.problem, 'problem')} to fix` : levels.check ? `${plural(levels.check, 'thing')} to look at` : 'nothing needs you';
  return { counts: { ...tally, levels, coverage: cov.line, coverage_by_step: cov.c.byStep, info: infoLines }, notes: own,
    plain: `${verb(ctx, 'Dry run', 'Live run')} finished: ${needs}. ${cov.line}.`, details: Object.entries(tally).map(([k, v]) => `${k}: ${v} steps`) };
}

// ---------- A / C: the stage's CSVs in alan-shared-resources (Claude 9.2: same deploy path, exact files, own commit) ----------
const sharedRepoOf = (ctx) => ctx.sharedRepo || SHARED;
export const SHARED_PUBLISH = {
  build_csvs: { stage: 'A', what: 'CSV', files: () => [...BUILT, 'raw-01-products-sqsp-export.csv'].map((f) => `csv/${f}`) },
  reviews: { stage: 'C', what: 'review file', files: () => ['csv processed/03 – combined_product_reviews.csv', 'csv processed/03b-google-pending-alan-review.csv',
    'csv processed/03b_google_matched.csv', 'csv/raw-03b-google-reviews.csv'] },
  export_09: { stage: 'H', what: 'keyword file', files: () => ['csv/09-url-target-keywords.csv'] }
};

// ---------- B / H: the chat database (backup first; Chat AI Bot endpoints) ----------
const B_EXPORT = 'csv processed/05-event-product-mappings-latest.csv';

/** B only: ingest steps 2–4 + the mappings export, then that export as its own commit in alan-shared-resources. */
async function liveSteps2to4(ctx, sb) {
  const exportOut = path.join(sb.root, 'live-05-export.csv');
  const steps = await liveIngestSteps({ exportOut, onProgress: ctx.progress, content: { store: ctx.store, runId: ctx.runId, force: !!ctx.forceFullReread } });
  const pub = publishSharedFile(sharedRepoOf(ctx), B_EXPORT, exportOut, `BAU B live: 05 event-product links export (run ${String(ctx.runId).slice(0, 8)})`);
  const plan = steps.content.plan;
  return { steps_2_4: { urls: steps.content.urls, checked: plan.checked, reingested: steps.content.reingested, unchanged: plan.unchanged, by_reason: plan.by_reason,
    force_full_reread: plan.force, failed: steps.content.failed.length, export_rows: steps.exportRows }, refetch_plan: plan, export_commit: pub.commit, export_unchanged: !!pub.unchanged };
}

/** Dry: the dry-ingest handler. Live: automatic backup, then the dry run's CSVs into the chat database (db-live.mjs). */
const dbStage = (stage, handler) => async (ctx) => {
  if (ctx.mode !== 'live') return handler(ctx);
  const sb = buildSandbox(ctx);
  const existing = (await ctx.store.queryAll(`csv_metadata?select=id,url&csv_type=in.(${DB_TYPES[stage].join(',')})`)).map((r) => r.url);
  const rpc = (fn, args) => ctx.store.query(`rpc/${fn}`, { method: 'POST', body: args });
  const r = await liveDbIngest({ stage, csvDir: path.join(sb.shared, 'csv'), runId: ctx.runId, existingUrls: existing }, { rpc, importFn: csvImport, onProgress: ctx.progress });
  const extra = stage === 'B' ? await liveSteps2to4(ctx, sb) : {};
  const types = DB_TYPES[stage].length;
  const took = r.reused ? `Reused the finished backup bau_bk_${r.run8}_* (taken before the first write)` : `Backed up ${Object.keys(r.backup).length} tables (bau_bk_${r.run8}_*) before writing`;
  return { counts: { backup: r.backup, backup_ms: r.timing_ms, backup_reused: r.reused, backup_run: r.run8, affected_urls: r.urls, imported: r.imported,
    promoted_from: ctx.promote?.run_id || null, ...extra, undo: `bau_restore_part('${r.run8}', each table) + admin refresh + finalize` },
    notes: [info(`${took}, then ingested ${types} CSV types.`)],
    plain: `Backed up, then ingested ${types} CSV types into the chat database (backup bau_bk_${r.run8}_*).`, details: Object.entries(r.backup).map(([t, n]) => `backup ${t}: ${n} rows`) };
};
/** The stage's own files whose new (sandbox) version differs from the shared repo, line endings ignored. */
export function sharedPublishSet(id, sb, repo) {
  const publish = SHARED_PUBLISH[id].files().filter((rel) => fs.existsSync(path.join(sb.shared, rel))
    && (!fs.existsSync(path.join(repo, rel)) || normText(path.join(repo, rel)) !== normText(path.join(sb.shared, rel))));
  return { publish, remove: [] };
}
const sharedDef = (id) => ({ ...SHARED_PUBLISH[id], sources: (sb) => [sb.shared], filesScope: true, cdn: false });
const NO_REMOVALS = { rows: [], unexplained: [], files_with_unexplained: [] };

/** Dry: run the generator and record the stage's publish list. Live: publish exactly that list (promote), no re-generation. */
const sharedStage = (id, handler) => async (ctx) => {
  const repo = sharedRepoOf(ctx);
  if (ctx.mode === 'live') {
    const sb = buildSandbox(ctx);
    const out = await livePublish(sharedDef(id), sb, ctx, { ...sharedPublishSet(id, sb, repo), removals: NO_REMOVALS, repo });
    return { ...out, counts: { ...(out.counts || {}), is_publish: true } };
  }
  const out = await handler(ctx);
  const set = sharedPublishSet(id, buildSandbox(ctx), repo);
  return { ...out, counts: { ...(out.counts || {}), files: set.publish, removed: [], publish_count: set.publish.length, is_publish: true, removals_unexplained: 0 } };
};

/** Generators never run in Live: the stage publishes the files its dry run already generated and reported. */
const promoted = (handler) => async (ctx) => (ctx.mode !== 'live' ? handler(ctx) : {
  status: 'skipped', notes: [info(`Not regenerated in Live: this stage publishes checked build ${String(ctx.promote?.run_id || '?').slice(0, 8)}'s files.`)],
  plain: `Published from checked build ${String(ctx.promote?.run_id || '?').slice(0, 8)} (not regenerated).`, counts: { promoted_from: ctx.promote?.run_id || null } });

export const HANDLERS = {
  preflight, build_csvs: sharedStage('build_csvs', buildCsvs), ingest_preliminary: dbStage('B', ingestPreliminary), reviews: sharedStage('reviews', reviews),
  product_schema: promoted(productSchema), publish_products: publishStep('publish_products'),
  event_posts: promoted(appCliStep('event-posts')), event_index: promoted(appCliStep('event-index')), publish_events: publishStep('publish_events'),
  blog_index: promoted(appCliStep('blog-index')), blog_posts: promoted(blogPosts), publish_blogs: publishStep('publish_blogs'),
  landing_pages: promoted(appCliStep('landings')), blocks_css: promoted(blocksCss), publish_landings: publishStep('publish_landings'),
  final_ingest: dbStage('H', finalIngest), export_09: sharedStage('export_09', export09),
  audit,
  summary
};

/** File or folder copy that overwrites (fs.cpSync fails on Windows when replacing some existing files). */
function copyInto(from, to) {
  if (fs.statSync(from).isDirectory()) return copyDir(from, to);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  return null;
}

/** Before a stage run: copy the prerequisite stages' saved outputs (their runs' sandboxes) into this run's sandbox. */
export function seedSandbox(ctx, sources) {
  const sb = buildSandbox(ctx);
  const seeded = [];
  for (const src of sources) {
    for (const seed of src.seeds) {
      // A seed is a path, or [path in the source sandbox, path in this one] (live B's 05 export).
      const [fromRel, rel] = Array.isArray(seed) ? seed : [seed, seed];
      const from = path.join(src.sandbox || '', fromRel);
      const have = !!src.sandbox && fs.existsSync(from);
      if (!have && src.optional) continue;
      if (!have) return { missing: `stage ${src.stage} (run ${String(src.run_id).slice(0, 8)}): ${fromRel}` };
      copyInto(from, path.join(sb.root, rel));
      seeded.push({ stage: src.stage, run_id: src.run_id, rel, from: fromRel, published: !!src.optional });
    }
  }
  fs.writeFileSync(path.join(sb.root, SEEDED_FILE), JSON.stringify(seeded, null, 2));
  return { seeded: seeded.map((s) => `${s.stage}: ${s.rel}`), root: sb.root };
}
