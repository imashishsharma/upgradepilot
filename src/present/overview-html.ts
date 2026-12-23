/**
 * The Overview panel: the first page of the report, written for the person
 * who decides — a CTO, an engineering manager. Renders `analysis/overview.ts`
 * and derives nothing: every number and sentence arrives already computed and
 * cited.
 */

import type { Overview, Risk } from '../analysis/overview.js';
import type { StackItem } from '../analysis/lifecycle.js';
import { escapeAttr, escapeText } from './svg.js';

export function overviewSection(overview: Overview): string {
  return [
    '<section class="ov">',
    `<p class="ov-verdict">${overview.verdict.map(escapeText).join(' ')}</p>`,
    risksHtml(overview.risks),
    stackHtml(overview.stack, overview.lifecycleCitation),
    readinessHtml(overview),
    glanceHtml(overview),
    '<p class="caption">Every statement here comes from the source, the build files, the git history, or a dated public ' +
      'lifecycle record, and lists where. No part of this page was written by a model. The other tabs hold the detail ' +
      'behind each point.</p>',
    '</section>',
  ].join('\n');
}

function risksHtml(risks: Risk[]): string {
  if (risks.length === 0) {
    return '<h3>Risks</h3><p>No risk crossed the bar to be shown here. The Findings tab lists everything that was measured.</p>';
  }
  return [
    '<h3>What needs attention</h3>',
    '<ol class="ov-risks">',
    ...risks.map(
      (risk) =>
        `<li class="ov-risk ov-${escapeAttr(risk.level)}">` +
        `<div class="ov-risk-head"><span class="ov-level">${escapeText(risk.level)}</span>` +
        `<span class="ov-risk-title">${escapeText(risk.title)}</span></div>` +
        `<p class="ov-why">${escapeText(risk.why)}</p>` +
        '<ul class="ov-evidence">' +
        risk.evidence.map((line) => `<li>${code(line)}</li>`).join('') +
        '</ul>' +
        `<p class="ov-action"><strong>Next step:</strong> ${code(risk.action)}</p>` +
        `<p class="ov-see"><label for="tab-${escapeAttr(risk.see)}">Detail →</label></p>` +
        '</li>',
    ),
    '</ol>',
  ].join('\n');
}

function stackHtml(stack: StackItem[], citation: string): string {
  if (stack.length === 0) return '';
  const state = (item: StackItem) =>
    item.state === 'supported'
      ? 'supported'
      : item.state === 'extended-only'
        ? `paid support only, to ${item.cycle?.extended}`
        : item.state === 'unsupported'
          ? `out of support since ${item.cycle?.eol}`
          : 'not in the lifecycle table';
  return [
    '<h3>How current the stack is</h3>',
    '<table class="ov-stack"><thead><tr><th>Framework</th><th>Version</th><th>Support</th><th>Newest line</th><th>Declared in</th></tr></thead><tbody>',
    ...stack.map(
      (item) =>
        `<tr class="ov-${escapeAttr(item.state)}"><td>${escapeText(item.name)}</td><td><code>${escapeText(item.version)}</code></td>` +
        `<td>${escapeText(state(item))}</td><td>${escapeText(item.latest ?? '')}${
          item.behind ? ` <span class="ov-muted">(${item.behind} behind)</span>` : ''
        }</td><td><code>${escapeText(item.file)}</code> <span class="ov-muted">${escapeText(item.where)}</span></td></tr>`,
    ),
    '</tbody></table>',
    `<p class="caption">Support dates: ${escapeText(citation)}.</p>`,
  ].join('\n');
}

function readinessHtml(overview: Overview): string {
  if (overview.readiness.length === 0) return '';
  return overview.readiness
    .map((entry) =>
      [
        `<h3>Upgrading ${escapeText(entry.product)} ${escapeText(entry.from)} → ${escapeText(entry.to)}</h3>`,
        entry.expected.length === 0
          ? '<p>None of the patterns that usually break this upgrade appear in the code.</p>'
          : '<p>Patterns that broke this upgrade in other applications, found here (an expectation, not a result):</p>',
        entry.expected.length === 0
          ? ''
          : '<ul class="ov-expected">' +
            entry.expected
              .map(
                (item) =>
                  `<li>${escapeText(item.title)} <span class="ov-muted">— ${item.places} place(s), ${escapeText(
                    item.disposition === 'mechanical' ? 'fixed automatically' : item.disposition === 'decision' ? 'needs your decision' : 'needs review',
                  )}</span></li>`,
              )
              .join('') +
            '</ul>',
        `<p>Run <code>${escapeText(entry.command)}</code> for the full plan with file and line, then <code>upgradepilot upgrade run</code> to do it on a branch.</p>`,
      ].join('\n'),
    )
    .join('\n');
}

function glanceHtml(overview: Overview): string {
  const g = overview.glance;
  const tile = (value: number, label: string) =>
    value > 0 ? `<div class="ov-tile"><span class="ov-value">${value.toLocaleString('en-US')}</span><span class="ov-label">${escapeText(label)}</span></div>` : '';
  return [
    '<h3>At a glance</h3>',
    '<div class="ov-tiles">',
    tile(g.sourceFiles, 'source files'),
    tile(g.endpoints, 'HTTP endpoints'),
    tile(g.tables, 'database tables'),
    tile(g.routes, 'screens (routes)'),
    tile(g.activeAuthors, `active authors, last ${g.windowMonths} months`),
    tile(g.recentCommits, `commits, last ${g.windowMonths} months`),
    '</div>',
    g.languages.length > 0
      ? `<p class="caption">${g.languages.map((entry) => `${escapeText(entry.language)}: ${entry.files.toLocaleString('en-US')} files`).join(' · ')}</p>`
      : '',
  ].join('\n');
}

/** Backticked spans become <code>. */
function code(text: string): string {
  return text
    .split('`')
    .map((part, i) => (i % 2 === 1 ? `<code>${escapeText(part)}</code>` : escapeText(part)))
    .join('');
}

export const OVERVIEW_STYLE = `
/* ------------------------------------------------------------ overview */
.ov-verdict { font-size: 17px; line-height: 1.55; margin: 4px 0 18px; max-width: 70ch; }
.ov-risks { list-style: none; padding: 0; margin: 0; display: grid; gap: 12px; }
.ov-risk { border: 1px solid var(--line); border-left: 4px solid var(--faint); border-radius: 8px;
           background: var(--panel); padding: 12px 16px; }
.ov-risk.ov-high { border-left-color: var(--warn); }
.ov-risk.ov-medium { border-left-color: var(--serious); }
.ov-risk.ov-low { border-left-color: var(--caution); }
.ov-risk-head { display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap; }
.ov-level { font-size: 11.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
.ov-high .ov-level { color: var(--warn); }
.ov-risk-title { font-weight: 650; font-size: 15.5px; }
.ov-why { margin: 6px 0; color: var(--text); }
.ov-evidence { margin: 6px 0; padding-left: 18px; color: var(--muted); font-size: 13.5px; }
.ov-evidence li { word-break: break-word; }
.ov-action { margin: 6px 0 2px; }
.ov-see label { color: var(--accent); cursor: pointer; font-size: 13.5px; }
.ov-stack { border-collapse: collapse; width: 100%; font-size: 13.5px; }
.ov-stack th, .ov-stack td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
.ov-stack tr.ov-unsupported td:nth-child(3) { color: var(--warn); font-weight: 600; }
.ov-stack tr.ov-extended-only td:nth-child(3) { color: var(--serious); font-weight: 600; }
.ov-muted { color: var(--muted); }
.ov-expected { margin: 6px 0; padding-left: 18px; }
.ov-tiles { display: flex; flex-wrap: wrap; gap: 10px; }
.ov-tile { border: 1px solid var(--line); border-radius: 8px; background: var(--panel); padding: 10px 14px; min-width: 140px; }
.ov-value { display: block; font-size: 22px; font-weight: 650; }
.ov-label { color: var(--muted); font-size: 12.5px; }
`;
