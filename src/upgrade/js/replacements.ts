/**
 * Libraries whose maintainers stopped, and the maintained fork that is a
 * drop-in replacement for each: the same modules and API under a new package
 * name. When a hop holds one of these (no release supports the new
 * framework), the fork replaces it in that hop — ADR-0050, amended.
 *
 * Each entry is a fact taken from the fork's own README and checked against
 * the registry (its peer ranges follow the framework's majors). The build and
 * the tests still judge the replacement like any other change.
 */

export interface Replacement {
  from: string;
  to: string;
  /** Where the fork says it is a drop-in replacement. */
  source: string;
}

export const ANGULAR_REPLACEMENTS: Replacement[] = [
  {
    from: 'ng-pick-datetime',
    to: '@danielmoncada/angular-datetime-picker',
    source: 'https://github.com/danielmoncada/date-time-picker — "a continuation of ng-pick-datetime", same modules',
  },
  {
    from: 'ngx-perfect-scrollbar',
    to: 'ngx-om-perfect-scrollbar',
    source: 'https://www.npmjs.com/package/ngx-om-perfect-scrollbar — fork of ngx-perfect-scrollbar for Ivy, same API',
  },
  {
    // ng-inline-svg's last release (13.1) asks for Angular 12; the fork's ranges are open (>=14.0.2).
    from: 'ng-inline-svg',
    to: 'ng-inline-svg-2',
    source: 'https://www.npmjs.com/package/ng-inline-svg-2 — "Formerly called ng-inline-svg", same InlineSVGModule',
  },
];

const esc = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * Point module specifiers and style paths at the fork: `'from'`, `'from/…'`,
 * `~from/…` in Sass, `node_modules/from/…` in angular.json. A string that only
 * contains the name (`my-from-wrapper`) is not a specifier and is left alone.
 * Null when nothing changed.
 */
export function rewriteSpecifiers(text: string, from: string, to: string): string | null {
  const pattern = new RegExp(`(['"~]|node_modules/)${esc(from)}(?=['"/])`, 'g');
  const next = text.replace(pattern, (_m, lead: string) => `${lead}${to}`);
  return next === text ? null : next;
}
