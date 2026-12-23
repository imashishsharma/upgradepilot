/**
 * The Security tab. Renders `analysis/security-view.ts`; derives nothing.
 * Secret values arrive masked from the scan and stay that way.
 */

import type { SecurityIssue, SecurityView, VulnerableDependencyView } from '../analysis/security-view.js';
import { escapeAttr, escapeText } from './svg.js';

const DISPOSITION: Record<string, string> = {
  fixable: 'can be fixed automatically',
  decision: 'needs your decision',
  review: 'needs a person to read it',
};

export function securitySection(view: SecurityView): string {
  if (!view.ran) {
    return '<p>The security scan did not run for this report. Run <code>upgradepilot security</code> (or <code>upgradepilot scan</code>).</p>';
  }
  const parts: string[] = [
    `<p class="lead">${escapeText(summary(view))}</p>`,
    '<p class="caption">Code and configuration rules read every tracked file outside tests; known vulnerabilities come from ' +
      'OSV (osv.dev) for the exact versions the build resolves. Secret values are never shown: only their first characters and length.</p>',
  ];
  if (view.issues.length > 0) {
    parts.push('<h3>In the code and configuration</h3>', '<ol class="sec-list">', ...view.issues.map(issueHtml), '</ol>');
  }
  if (view.dependencies.length > 0) {
    parts.push(
      '<h3>Dependencies with known vulnerabilities</h3>',
      '<table class="sec-deps"><thead><tr><th>Dependency</th><th>Severity</th><th>Fix</th><th>Advisories</th></tr></thead><tbody>',
      ...view.dependencies.map(dependencyHtml),
      '</tbody></table>',
    );
  } else {
    parts.push('<p>No dependency vulnerabilities were reported (or the lookup ran offline).</p>');
  }
  return parts.join('\n');
}

function summary(view: SecurityView): string {
  const high = view.issues.filter((issue) => issue.severity === 'high').length;
  const deps = view.dependencies.length;
  const fixable = view.dependencies.filter((dep) => dep.disposition === 'fixable').length;
  return (
    `${view.issues.length} problem(s) in code and configuration, ${high} of them high; ` +
    `${deps} dependenc${deps === 1 ? 'y' : 'ies'} with known vulnerabilities, ${fixable} fixable by a compatible upgrade.`
  );
}

function issueHtml(issue: SecurityIssue): string {
  return (
    `<li class="sec-item sev-${escapeAttr(issue.severity)}">` +
    `<div class="sec-head"><span class="tag sev">${escapeText(issue.severity)}</span> <strong>${escapeText(issue.title)}</strong> ` +
    `<span class="ov-muted">— ${escapeText(DISPOSITION[issue.disposition] ?? issue.disposition)}</span></div>` +
    `<p>${escapeText(issue.why)}</p>` +
    `<p><strong>Fix:</strong> ${escapeText(issue.fix)}</p>` +
    '<ul class="sec-at">' +
    issue.at.slice(0, 12).map((at) => `<li><code>${escapeText(at)}</code></li>`).join('') +
    (issue.at.length > 12 ? `<li>…and ${issue.at.length - 12} more</li>` : '') +
    '</ul></li>'
  );
}

function dependencyHtml(dep: VulnerableDependencyView): string {
  return (
    `<tr class="sev-${escapeAttr(dep.severity)}"><td><code>${escapeText(dep.title.split(':').slice(0, -1).join(':') || dep.title)}</code>${
      dep.direct ? '' : ' <span class="ov-muted">(transitive)</span>'
    }</td>` +
    `<td>${escapeText(dep.severity)}</td>` +
    `<td>${escapeText(dep.fixVersion ?? 'no single fix')}${dep.disposition === 'fixable' ? ' <span class="ov-muted">(compatible)</span>' : ''}</td>` +
    `<td>${dep.advisories
      .slice(0, 4)
      .map((advisory) => `<a href="${escapeAttr(advisory.url)}">${escapeText(advisory.id)}</a>`)
      .join(', ')}${dep.advisories.length > 4 ? ` +${dep.advisories.length - 4}` : ''}</td></tr>`
  );
}

export const SECURITY_STYLE = `
/* ------------------------------------------------------------ security */
.sec-list { list-style: none; padding: 0; display: grid; gap: 10px; }
.sec-item { border: 1px solid var(--line); border-radius: 8px; padding: 10px 14px; background: var(--panel); }
.sec-at { margin: 4px 0; padding-left: 18px; font-size: 12.5px; color: var(--muted); }
.sec-at li { word-break: break-all; }
.sec-deps { border-collapse: collapse; width: 100%; font-size: 13px; }
.sec-deps th, .sec-deps td { text-align: left; padding: 5px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
.sec-deps tr.sev-high td:nth-child(2) { color: var(--warn); font-weight: 600; }
`;
