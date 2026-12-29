/**
 * Update-all API (state only — the runner on Alan's PC executes the steps).
 *   GET  /api/update-all?run=latest|<id>     → { run, steps, registry, stages: { defs, history, plans }, page_choices }
 *   GET  /api/update-all?runs=10             → recent runs
 *   POST { action: 'start', mode: 'dry', include_audit, stages? } → request Run all (stages omitted) or a stage run
 *        (stages: ['E'] or a chain ['A','B','E']). A stage run whose prerequisites are missing, older than 7 days or
 *        stale is refused with 409 { error: 'Run A and B first', plan: { chain, chainLabel } } — never forced.
 *        Live refused until UPDATE_ALL_LIVE_ENABLED=1 and role alan.
 *   POST { action: 'resume', run_id }        → re-request a failed run from its failed step
 *        (+ wait_for_refresh: true = "Run when it finishes": held while the Monday full refresh is running)
 *   POST { action: 'cancel', run_id }
 *   POST { action: 'page_choice', url, choice: service|landing|exclude, suggested } → P16: Alan's choice for a new 06 page
 *   GET  ?page_choices=1 → every saved choice; POST { action: 'page_choice_clear_test' } → removes simulated test rows only
 * Auth: Mission Control session token (same login as the dashboard).
 */
const { json, cors, readBody, requireAuth, sb } = require('./mc/_lib');
const REGISTRY = require('../runner/steps.json');
const { STAGES, planStage, stageHistory, liveDoneHistory, sortStages } = require('../runner/stages.cjs');
const { liveState, livePlan, undoRequest } = require('./_bau-live');
const { stepEstimates, stageTypical, runnerState, latestAudit } = require('./_bau-progress');
const { latestCheckAll, publishAllPlan, stageCheckStale, ownPublishShas, STALE_TIP } = require('../runner/publish-all-plan.cjs');
const { mergeChoiceProducts } = require('../runner/review-choice-products.cjs');

const ACTIVE = 'status=in.(requested,running)';
const SITE = /^https:\/\/www\.alanranger\.com\/[a-z0-9\-/]+$/;
const RENDER_API = 'https://ai-geo-audit.vercel.app/api/aigeo/traditional-seo-render';

/** Latest main commit on a public GitHub repo (committed_at), or null if the lookup fails. */
async function githubHead(repo) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    const r = await fetch(`https://api.github.com/repos/alanranger/${repo}/commits/main`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'apps-dashboard-bau' }, signal: ctrl.signal
    });
    clearTimeout(t);
    if (!r.ok) return null;
    const j = await r.json();
    return { sha: j.sha || null, committed_at: j.commit?.committer?.date || j.commit?.author?.date || null };
  } catch {
    return null;
  }
}

async function repoHeads() {
  const [schema, shared] = await Promise.all([githubHead('alanranger-schema'), githubHead('alan-shared-resources')]);
  return { schema, shared };
}

const recentRuns = () => sb('update_all_runs?select=id,mode,status,stages,stage_results,options,requested_at,started_at,finished_at&order=requested_at.desc&limit=60');

/** B's checked line: how many pages a live B would re-read in full (the check's refetch plan, kept in its step counts). */
async function addRefetchCount(dry) {
  const b = dry.B;
  if (!b?.run_id || !/^[0-9a-f-]{36}$/.test(b.run_id)) return;
  const [step] = await sb(`update_all_steps?select=plan:counts->refetch_plan&run_id=eq.${b.run_id}&step_id=eq.ingest_preliminary`).catch(() => []);
  if (step?.plan?.checked) b.refetch = { reingest: step.plan.reingest, checked: step.plan.checked };
}

async function stagesInfo() {
  const runs = await recentRuns();
  const history = { dry: stageHistory(runs, 'dry'), live: stageHistory(runs, 'live'), live_done: liveDoneHistory(runs) };
  await addRefetchCount(history.dry);
  const plans = Object.fromEntries(STAGES.map((s) => [s.id, planStage([s.id], history.dry)]));
  return { defs: STAGES.map(({ id, name, steps, needs, needsAny }) => ({ id, name, steps, needs, needsAny: needsAny || null })), history, plans, typical: stageTypical(runs) };
}

async function pageChoices(run) {
  const urls = (run?.needs_alan || []).filter((n) => n.kind === 'new_08_page').map((n) => n.url);
  if (!urls.length) return [];
  return sb(`bau_page_choices?url=in.(${urls.map((u) => `"${encodeURIComponent(u)}"`).join(',')})`);
}

/** Saved decisions for this run's held reviews (so a decided review shows as saved, never asked twice). */
async function reviewChoices(run) {
  const keys = (run?.needs_alan || []).filter((n) => n.kind === 'held_review').map((n) => n.key).filter((k) => /^[\w-]+$/.test(k));
  return keys.length ? sb(`bau_review_choices?review_key=in.(${keys.join(',')})`) : [];
}

/** Booking Sheet services are merged here so the picker updates without re-running reviews. */
function stepsWithServiceChoices(steps) {
  return (steps || []).map((s) => {
    if (s.step_id !== 'reviews' || !s.counts || !Array.isArray(s.counts.products_for_choice)) return s;
    return { ...s, counts: { ...s.counts, products_for_choice: mergeChoiceProducts(s.counts.products_for_choice) } };
  });
}

async function latestRun(id, session) {
  const q = id && id !== 'latest' ? `update_all_runs?id=eq.${encodeURIComponent(id)}` : 'update_all_runs?order=requested_at.desc&limit=1';
  const run = (await sb(q))[0] || null;
  const steps = stepsWithServiceChoices(run ? await sb(`update_all_steps?run_id=eq.${run.id}&order=ord.asc`) : []);
  const [stages, estimates, runner, audit, runs, heads] = await Promise.all([
    stagesInfo(), stepEstimates(run), runnerState(), latestAudit(), recentRuns(), repoHeads()]);
  const checkAll = latestCheckAll(runs);
  const planOpts = { liveDone: stages.history.live_done, repoHeads: heads };
  return { run, steps, registry: REGISTRY, stages: { ...stages, audit }, live: liveState(session, stages.history), page_choices: await pageChoices(run), review_choices: await reviewChoices(run),
    publish_all: publishAllPlan(checkAll, planOpts), repo_heads: heads, estimates, runner, server_now: new Date().toISOString() };
}

const historyNow = async () => { const runs = await recentRuns(); return { dry: stageHistory(runs, 'dry'), live: stageHistory(runs, 'live'), live_done: liveDoneHistory(runs) }; };

/** Valid stage letters in order, or null for Run all. */
function cleanStages(stages) {
  if (!Array.isArray(stages) || !stages.length) return null;
  const ids = new Set(STAGES.map((s) => s.id));
  const picked = sortStages(stages.filter((s) => ids.has(s)));
  return picked.length ? picked : null;
}

/** Test aid (dry only): pretend these pages are new in 06 so the 08 buttons can be exercised. */
const simulated = (mode, urls) => (mode === 'dry' && Array.isArray(urls) ? urls.filter((u) => SITE.test(u)).slice(0, 5) : []);

/** Live promotes the stage's latest dry run (the runner re-checks this, and that the files are unchanged). */
function liveRefusal(stage, dry, liveDone = {}, heads = {}, ownShas = null) {
  // Stage I promotes nothing: live I starts the full audit ① now (the runner also refuses while ① is running).
  if (stage === 'I') return new Date().getUTCDay() === 1 ? 'Never on a Monday: the Monday cron runs ①' : null;
  if (!dry) return `Stage ${stage} has no checked build — click 1. Build & check first`;
  if (!['ok', 'warn'].includes(dry.status)) return `Stage ${stage}'s last check ${dry.status} — click 1. Build & check again`;
  if (Date.now() - Date.parse(dry.finished_at) > 7 * 24 * 3600 * 1000) return `Stage ${stage}'s checked build is older than 7 days — click 1. Build & check again`;
  // B writes only the database (its safety is the automatic backup), so it has no file list to check.
  if (dry.removals_unexplained == null && stage !== 'B') return `Stage ${stage}'s checked build predates the removal check — click 1. Build & check again`;
  if (dry.removals_unexplained) return `Stage ${stage}'s checked build has ${dry.removals_unexplained} unexplained removals — Live is blocked until they are fixed or explained`;
  if (stageCheckStale(stage, dry, liveDone[stage], heads, ownShas).stale) return STALE_TIP;
  return null;
}

/** Live: switched on, Alan only, one stage per run — Run all live only once every stage A–I has run live once. */
async function liveGate(session, body, mode) {
  if (mode !== 'live') return null;
  if (process.env.UPDATE_ALL_LIVE_ENABLED !== '1' || session.role !== 'alan') return [403, { error: 'LIVE mode is not enabled yet' }];
  const runAll = !Array.isArray(body.stages) || !body.stages.length;
  // Alan 4 Nov: stage by stage for now (the runner promotes one stage per live run).
  if (runAll) return [400, { error: "Live Run all isn't available. Run all builds and checks every stage; then publish each stage with its own Publish live… button." }];
  if (!runAll && body.stages.length !== 1) return [400, { error: "Live runs one stage at a time — use that stage's 2. Publish live… button" }];
  return null;
}

/** Dry stage runs check their prerequisites; a live stage checks the dry run it would promote. */
async function stageRefusal(stages, mode, body) {
  const runs = await recentRuns();
  const history = stageHistory(runs, 'dry');
  if (mode === 'live') {
    const liveDone = liveDoneHistory(runs);
    const heads = await repoHeads();
    const stage = stages[0];
    const dry = history[stage];
    const pinned = typeof body?.checked_build === 'string' ? body.checked_build : '';
    if (pinned && dry?.run_id !== pinned) {
      return [409, { error: 'A newer Check all replaced this checked build. Stop and run Check all stages again.' }];
    }
    const own = pinned ? ownPublishShas(pinned, runs) : null;
    const why = liveRefusal(stage, dry, liveDone, heads, own);
    return why ? [409, { error: why }] : null;
  }
  const plan = planStage(stages, history);
  return plan.ok ? null : [409, { error: plan.message, plan }];
}

async function start(session, body) {
  const mode = body.mode === 'live' ? 'live' : 'dry';
  const gate = await liveGate(session, body, mode);
  if (gate) return gate;
  const active = await sb(`update_all_runs?${ACTIVE}&limit=1`);
  if (active.length) return [409, { error: 'a run is already requested or running', run: active[0] }];
  const stages = cleanStages(body.stages);
  const refused = stages ? await stageRefusal(stages, mode, body) : null;
  if (refused) return refused;
  const sim = simulated(mode, body.simulate_new_08);
  const held = mode === 'dry' ? Math.min(4, Math.max(0, Number(body.simulate_held_reviews) || 0)) : 0;
  // "Force full re-read" (live B only): every imported page is re-ingested, not just the changed ones.
  const force = mode === 'live' && stages?.length === 1 && stages[0] === 'B' && body.force_full_reread === true;
  const options = { ...(sim.length ? { simulate_new_08: sim } : {}), ...(held ? { simulate_held_reviews: held } : {}), ...(force ? { force_full_reread: true } : {}) };
  const run = (await sb('update_all_runs', { method: 'POST',
    body: { mode, status: 'requested', requested_by: session.role, include_audit: stages ? stages.includes('I') : body.include_audit !== false, stages, options } }))[0];
  return [200, { run }];
}

/**
 * Resume re-runs from the failed step; a live run passes the same live gate as starting one.
 * wait_for_refresh ("Run when it finishes"): the runner holds the run while the Monday full refresh is running.
 */
async function resume(session, body) {
  const [target] = await sb(`update_all_runs?id=eq.${encodeURIComponent(body.run_id)}&select=mode,stages,options`);
  if (!target) return [404, { error: 'run not found' }];
  const gate = await liveGate(session, { stages: target.stages }, target.mode);
  if (gate) return gate;
  const steps = await sb(`update_all_steps?run_id=eq.${encodeURIComponent(body.run_id)}&order=ord.asc`);
  const failed = steps.find((s) => s.status === 'fail' || s.status === 'running');
  if (!failed) return [400, { error: 'nothing to resume' }];
  const queued = body.wait_for_refresh === true ? { options: { ...(target.options || {}), wait_for_refresh: true }, cooldown_until: null } : {};
  const run = (await sb(`update_all_runs?id=eq.${encodeURIComponent(body.run_id)}`, { method: 'PATCH',
    body: { status: 'requested', resume_from: failed.step_id, error: null, finished_at: null, ...queued } }))[0];
  return [200, { run, resume_from: failed.step_id }];
}

async function cancel(body) {
  const run = (await sb(`update_all_runs?id=eq.${encodeURIComponent(body.run_id)}&${ACTIVE}`, { method: 'PATCH',
    body: { status: 'cancelled', finished_at: new Date().toISOString() } }))[0];
  return run ? [200, { run }] : [400, { error: 'run is not active' }];
}

/** Cancel a running full audit ① (fault_monitor_runs trad_seo), so a fresh Check all / Publish all can start one. */
async function cancelAudit(body) {
  const reason = String(body.reason || 'cancelled_from_bau').slice(0, 240);
  const res = await fetch(RENDER_API, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'cancel', runId: body.run_id || undefined })
  }).then((r) => r.json()).catch((e) => ({ ok: false, error: String(e.message || e) }));
  if (res?.run_id && res.cancelled) {
    await sb(`fault_monitor_runs?id=eq.${encodeURIComponent(res.run_id)}`, {
      method: 'PATCH', body: { error: reason, finished_at: new Date().toISOString(), status: 'cancelled' }
    }).catch(() => null);
  }
  return [200, { ...res, reason }];
}

/** P16: save Alan's choice for a page new in 06 (Exclude included), so it is never asked about twice. */
async function pageChoice(session, body) {
  if (!SITE.test(String(body.url || '')) || !['service', 'landing', 'exclude'].includes(body.choice)) return [400, { error: 'url and choice (service, landing, exclude) required' }];
  const row = { url: body.url, choice: body.choice, suggested: ['service', 'landing'].includes(body.suggested) ? body.suggested : null,
    decided_by: session.role, decided_at: new Date().toISOString() };
  const saved = await sb('bau_page_choices?on_conflict=url', { method: 'POST', body: row, prefer: 'resolution=merge-duplicates,return=representation' });
  return [200, { choice: saved[0] }];
}

/** Test clean-up: removes only choices saved for simulated pages (/bau-test-simulated-…). */
async function clearTestChoices() {
  const gone = await sb('bau_page_choices?url=like.*bau-test-simulated-*', { method: 'DELETE' });
  return [200, { removed: (gone || []).length }];
}

const REVIEW_CHOICES = ['product', 'business_level', 'exclude'];
/** Batch 8: Alan's decision on a held review (key = opaque hash from the run; no name is sent). */
async function reviewChoice(session, body) {
  const key = String(body.review_key || '');
  if (!/^[\w-]{6,40}$/.test(key) || !REVIEW_CHOICES.includes(body.choice)) return [400, { error: 'review_key and choice (product, business_level, exclude) required' }];
  if (body.choice === 'product' && !/^[a-z0-9-]+$/.test(String(body.product_slug || ''))) return [400, { error: 'product_slug required' }];
  if (body.choice === 'exclude' && !String(body.reason || '').trim()) return [400, { error: 'a reason is required to exclude' }];
  const row = { review_key: key, choice: body.choice, product_slug: body.choice === 'product' ? body.product_slug : null,
    reason: body.choice === 'exclude' ? String(body.reason).trim().slice(0, 200) : null, suggested: body.suggested || null,
    decided_by: session.role, decided_at: new Date().toISOString() };
  const saved = await sb('bau_review_choices?on_conflict=review_key', { method: 'POST', body: row, prefer: 'resolution=merge-duplicates,return=representation' });
  return [200, { choice: saved[0] }];
}

/** Test clean-up: removes only choices saved for simulated held reviews (bau-test-…). */
async function clearTestReviewChoices() {
  const gone = await sb('bau_review_choices?review_key=like.bau-test-*', { method: 'DELETE' });
  return [200, { removed: (gone || []).length }];
}

/** "Undo this stage" (live): reverse the stage's latest live publish; the runner re-checks it before acting. */
async function undo(session, body) {
  const active = (await sb(`update_all_runs?${ACTIVE}&limit=1`))[0] || null;
  return undoRequest(session, body, await historyNow(), active);
}

const SHARED = 'G:/Dropbox/alan ranger photography/Website Code/alan-shared-resources';

/** After a live publish: resubmit the sitemap when new public URLs went live. A failure stays a warning. */
async function tellGoogle(session, body) {
  if (session.role !== 'alan') return [403, { error: 'Alan only' }];
  const nudge = await import('../runner/sitemap-nudge.mjs');
  const { refreshGoogleAccessToken } = await import('../../AI GEO Audit/lib/google-token.js');
  const commits = (body.commits || []).map((c) => c && c.commit).filter(Boolean);
  const added = body.manual ? (body.urls || []) : nudge.addedInCommits(SHARED, commits);
  const lastRows = await sb('sitemap_submits?select=submitted_at,new_urls,outcome&outcome=eq.ok&order=submitted_at.desc&limit=1');
  const last = lastRows[0] ? { submitted_at: lastRows[0].submitted_at, new_urls: lastRows[0].new_urls || [] } : null;
  const decision = nudge.sitemapDecision({ added, last, now: new Date().toISOString() });
  let result = decision;
  if (decision.submit) {
    const env = nudge.loadGoogleEnv();
    try {
      const token = await refreshGoogleAccessToken({
        clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET,
        refreshToken: env.GOOGLE_REFRESH_TOKEN, label: 'gsc', delays: []
      });
      if (!nudge.scopeAllowsSubmit(token.scope)) {
        result = { ...decision, submit: false, status: 'warn', text: `Tell Google about new pages needs scope ${nudge.WRITE_SCOPE}. The current Search Console connection does not include it.` };
      } else {
        const api = await nudge.submitSitemap(token.accessToken);
        result = api.ok ? decision : { ...decision, status: 'warn', text: `Tell Google about new pages failed (HTTP ${api.status}). The publish still stands.`, api_status: api.status, api_body: api.body };
      }
    } catch (e) {
      result = { ...decision, status: 'warn', text: `Tell Google about new pages failed (${e.code || 'error'}). The publish still stands.` };
    }
  }
  if (result.submit || result.status === 'warn') {
    await sb('sitemap_submits', { method: 'POST', body: {
      property_url: nudge.SITE, outcome: result.status, new_count: (result.urls || []).length,
      new_urls: result.urls || [], api_status: result.api_status || null, api_body: result.api_body || result.text
    }, prefer: 'return=minimal' });
  }
  return [200, { status: result.status, text: result.text, new_count: (result.urls || []).length }];
}

const ACTIONS = { start, resume, cancel: (s, b) => cancel(b), cancel_audit: (s, b) => cancelAudit(b),
  page_choice: pageChoice, page_choice_clear_test: () => clearTestChoices(),
  review_choice: reviewChoice, review_choice_clear_test: () => clearTestReviewChoices(), undo,
  tell_google: tellGoogle };

module.exports = async function handler(req, res) {
  if (cors(req, res)) return;
  const session = requireAuth(req, res);
  if (!session) return;
  try {
    if (req.method === 'GET') {
      const url = new URL(req.url, 'http://x');
      if (url.searchParams.get('runs')) return json(res, 200, { runs: await sb(`update_all_runs?order=requested_at.desc&limit=${Math.min(50, Number(url.searchParams.get('runs')) || 10)}`) });
      if (url.searchParams.get('page_choices')) return json(res, 200, { choices: await sb('bau_page_choices?order=url.asc') });
      if (url.searchParams.get('review_choices')) return json(res, 200, { choices: await sb('bau_review_choices?order=review_key.asc') });
      const plan = url.searchParams.get('live_plan');
      if (plan) {
        const hist = await historyNow();
        const heads = await repoHeads();
        return json(res, 200, await livePlan(plan, hist, (stage, dry) => liveRefusal(stage, dry, hist.live_done, heads)));
      }
      return json(res, 200, await latestRun(url.searchParams.get('run'), session));
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
    const body = await readBody(req);
    const action = ACTIONS[body.action];
    if (!action) return json(res, 400, { error: 'unknown action' });
    const [status, payload] = await action(session, body);
    return json(res, status, payload);
  } catch (e) {
    return json(res, e.status || 500, { error: e.message || 'error' });
  }
};
