// Reads the CodSpeed performance result of a PR head commit.
//
// CodSpeed reports each analysis in the `CodSpeed Performance Analysis` check
// run of its GitHub App. A regression has the conclusion `neutral` (or
// `failure` when a performance gate fails), so the CI bucket of `readChecks`
// does not show it as a failing check. When no check run exists, a
// `codspeed[bot]` PR comment for the head commit is the result.
//
// The result only describes what CodSpeed measured. It does not decide whether
// the PR caused a regression or whether the regression can be fixed.

export const CODSPEED_APP = 'codspeed';
export const CODSPEED_LOGIN = 'codspeed[bot]';
const CODSPEED_MARKER = '<!-- __CODSPEED_PERFORMANCE_REPORT_COMMENT__ -->';

// The rows of the "Performance Changes" table that start with the given
// marker: `| ❌ | [`` name ``](url) | base | head | change |`.
function tableRows(text, marker) {
  const rows = [];
  for (const line of String(text ?? '').split('\n')) {
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
    if (cells.length < 5 || cells[0] !== marker) continue;
    const link = /^\[(.*)\]\((\S+)\)$/.exec(cells[1]);
    const name = (link ? link[1] : cells[1]).replace(/^`+\s*|\s*`+$/g, '');
    rows.push({ benchmark: name, url: link?.[2] ?? null, base: cells[2], head: cells[3], change: cells[4] });
  }
  return rows;
}

function badgeCount(text, label) {
  const match = new RegExp('`[^`\\d]*(\\d+)` ' + label).exec(String(text ?? ''));
  return match ? Number(match[1]) : null;
}

// Warnings that say a change might not come from the code, for example
// "4 benchmarks with a significant change ran on different hardware".
function warnings(text) {
  return [...String(text ?? '').matchAll(/^>\s*:warning:\s*\*\*(.+?)\*\*\s*$/gm)].map(m => m[1].trim());
}

function comparing(text) {
  const m = /Comparing <code>([^<]*)<\/code> \(([0-9a-f]{7,40})\) with <code>([^<]*)<\/code> \(([0-9a-f]{7,40})\)/.exec(String(text ?? ''));
  return m ? { headBranch: m[1], headSha: m[2], baseBranch: m[3], baseSha: m[4] } : null;
}

function report(text) {
  const regressions = tableRows(text, '❌');
  const regressed = badgeCount(text, 'regressed') ?? regressions.length;
  return {
    regressedCount: Math.max(regressed, regressions.length),
    improvedCount: badgeCount(text, 'improved') ?? tableRows(text, '⚡').length,
    regressions,
    warnings: warnings(text),
    comparing: comparing(text),
  };
}

// run: the latest CodSpeed check run of the head commit.
export function evaluateCheckRun(run) {
  const base = { source: 'check-run', title: run.output?.title ?? run.name, conclusion: run.conclusion ?? null,
    link: run.details_url ?? null, checkRunUrl: run.html_url ?? null };
  if (run.status !== 'completed') return { state: 'pending', ...base, status: run.status, ...report('') };
  const details = report(run.output?.summary);
  const regressedTitle = /regress|degrade/i.test(base.title ?? '');
  if (details.regressedCount > 0 || regressedTitle) return { state: 'regressed', ...base, ...details };
  if (run.conclusion === 'success') return { state: 'passed', ...base, ...details };
  // A failed or neutral analysis without a regression, for example a setup
  // error. Read the check run for details.
  return { state: 'unknown', ...base, ...details };
}

// comment: the latest CodSpeed report comment of the PR. Returns null when it
// does not report on the head commit.
export function evaluateComment(comment, headSha) {
  const body = comment.body ?? '';
  const details = report(body);
  if (!details.comparing || !headSha.startsWith(details.comparing.headSha)) return null;
  const heading = /^## Merging this PR will (.+)$/m.exec(body)?.[1].replaceAll('*', '').trim() ?? null;
  const base = { source: 'comment', title: heading, conclusion: null, link: comment.html_url ?? null, checkRunUrl: null };
  if (details.regressedCount > 0 || /regress|degrade/i.test(heading ?? '')) return { state: 'regressed', ...base, ...details };
  if (heading && /^(not alter performance|improve performance\b)/.test(heading)) return { state: 'passed', ...base, ...details };
  return { state: 'unknown', ...base, ...details };
}

// runs: the latest check runs of the head commit. readComments: a function
// that returns the issue comments of the PR; it is called only when no
// CodSpeed check run exists.
export function evaluateCodspeed(runs, readComments, headSha) {
  const analysis = runs.filter(run => run.app?.slug === CODSPEED_APP && (!run.head_sha || run.head_sha === headSha))
    .sort((a, b) => b.id - a.id)[0];
  if (analysis) return evaluateCheckRun(analysis);
  const reports = readComments().filter(c => c.user?.login === CODSPEED_LOGIN && (c.body ?? '').includes(CODSPEED_MARKER))
    .sort((a, b) => Date.parse(b.updated_at ?? b.created_at) - Date.parse(a.updated_at ?? a.created_at));
  const result = reports.length ? evaluateComment(reports[0], headSha) : null;
  return result ?? { state: 'absent', source: null, title: null, conclusion: null, link: null, checkRunUrl: null, ...report('') };
}
