// advisories: open Dependabot alerts, grouped by the package and lockfile that one update changes.

import { getOrAdd, gh } from './common.mjs';

const SEVERITIES = ['critical', 'high', 'medium', 'low'];
const rank = (severity) => {
  const index = SEVERITIES.indexOf(severity);
  return index < 0 ? SEVERITIES.length : index;
};

/** Group alerts of the GitHub API, the most severe group first. */
export function groupAlerts(alerts) {
  const groups = new Map();
  for (const alert of alerts) {
    const { package: { ecosystem, name }, manifest_path: manifest, scope, relationship } = alert.dependency;
    const group = getOrAdd(groups, JSON.stringify([ecosystem, name, manifest]),
      () => ({ ecosystem, name, manifest, scope, relationship, alerts: [] }));
    group.alerts.push({
      number: alert.number, url: alert.html_url, id: alert.security_advisory.ghsa_id,
      severity: alert.security_vulnerability.severity, summary: alert.security_advisory.summary,
      vulnerable: alert.security_vulnerability.vulnerable_version_range,
      // null: no version has the fix.
      patched: alert.security_vulnerability.first_patched_version?.identifier ?? null,
      createdAt: alert.created_at,
    });
  }
  return [...groups.values()].map(({ alerts: items, ...group }) => {
    const sorted = items.sort((a, b) => rank(a.severity) - rank(b.severity) || a.number - b.number);
    return { ...group, severity: sorted[0].severity, alerts: sorted };
  }).sort((a, b) => rank(a.severity) - rank(b.severity) || a.alerts[0].number - b.alerts[0].number);
}

export async function advisories(repo) {
  let pages;
  try {
    pages = await gh('api', '--paginate', '--slurp', `repos/${repo}/dependabot/alerts?state=open&per_page=100`);
  } catch (error) {
    // Disabled alerts and a missing permission are not "no alerts". Other errors are failures.
    if (!/HTTP 40[34]/.test(error.message) || /rate limit/i.test(error.message)) throw error;
    return { repo, available: false, reason: error.message.split('\n')[0], packages: null };
  }
  const alerts = pages.flat();
  return { repo, available: true, alerts: alerts.length, packages: groupAlerts(alerts) };
}
