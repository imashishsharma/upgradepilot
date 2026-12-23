/**
 * Spring Boot 2.4 changed how configuration files are read, and four profile
 * keys became invalid in a profile-specific file (`application-dev.yml`):
 * `spring.profiles.include`, `active`, `default` and `group`. The application
 * then refuses to start, though it builds and its tests pass, because tests
 * rarely load those profiles (a JHipster 6 application: `include: swagger` in
 * every environment's file).
 *
 * The exact replacement for `include` is a profile group on the main file:
 * `spring.profiles.group.dev: [swagger]` activates swagger with dev, as the
 * include did. `active` in a profile-specific file was already ignored, because
 * the profile was active by the time its file was read, so it is removed and
 * the report says so.
 */

import { isDeepStrictEqual } from 'node:util';

import { isScalar, isSeq, parse, parseAllDocuments, parseDocument } from 'yaml';

export interface ProfileGroupsResult {
  /** The new text of every file that changed, by the name it was given under. */
  files: Record<string, string>;
  changed: string[];
  notes: string[];
}

const PROFILE_FILE = /^(.*\/)?application-([\w.-]+)\.ya?ml$/;
const MAIN_FILE = /^(.*\/)?application\.ya?ml$/;

/**
 * Rewrite one directory's application*.yml files, editing only the lines of
 * the keys that move; null when nothing needs to change or it cannot be done
 * exactly (several documents in a file, no main file to group in, a group
 * already declared, or a result that parses to anything but the intended
 * change).
 */
export function profileGroups(files: Record<string, string>): ProfileGroupsResult | null {
  const mainName = Object.keys(files).find((name) => MAIN_FILE.test(name));
  const groups = new Map<string, string[]>();
  const out: Record<string, string> = {};
  const notes: string[] = [];
  for (const [name, text] of Object.entries(files)) {
    const profile = PROFILE_FILE.exec(name)?.[2];
    if (profile === undefined || parseAllDocuments(text).length !== 1) continue;
    const doc = parseDocument(text);
    if (doc.errors.length > 0) continue;
    const include = doc.getIn(['spring', 'profiles', 'include'], true);
    const active = doc.getIn(['spring', 'profiles', 'active'], true);
    if (include === undefined && active === undefined) continue;
    const names = include === undefined ? [] : profileNames(include);
    if (names === null) continue;
    const activeValue = isScalar(active) ? active.value : null;

    let lines = text.split('\n');
    for (const key of ['include', 'active']) lines = removeKey(lines, ['spring', 'profiles', key]) ?? lines;
    if (isEmptyBlock(lines, ['spring', 'profiles'])) lines = removeKey(lines, ['spring', 'profiles']) ?? lines;
    if (isEmptyBlock(lines, ['spring'])) lines = removeKey(lines, ['spring']) ?? lines;
    const next = lines.join('\n');

    // Exact: the file now parses to what it did, without those two keys.
    const expected = parse(text) as Record<string, unknown>;
    const spring = expected['spring'] as Record<string, unknown>;
    const profiles = spring['profiles'] as Record<string, unknown>;
    delete profiles['include'];
    delete profiles['active'];
    if (Object.keys(profiles).length === 0) delete spring['profiles'];
    if (Object.keys(spring).length === 0) delete expected['spring'];
    if (!isDeepStrictEqual(parse(next) ?? {}, expected)) continue;

    if (names.length > 0) groups.set(profile, names);
    if (activeValue !== null && activeValue !== '') {
      notes.push(`${name} set spring.profiles.active: ${String(activeValue)}, which Spring Boot ignores in a profile-specific file; it was removed.`);
    }
    out[name] = next;
  }
  if (Object.keys(out).length === 0) return null;
  if (groups.size > 0) {
    if (mainName === undefined) return null;
    const text = files[mainName]!;
    if (parseAllDocuments(text).length !== 1 || parseDocument(text).errors.length > 0) return null;
    const before = (parse(text) ?? {}) as Record<string, Record<string, Record<string, unknown>>>;
    if (before['spring']?.['profiles']?.['group'] !== undefined) return null;
    const next = addGroups(text.split('\n'), groups).join('\n');
    const expected = structuredClone(before);
    expected['spring'] ??= {};
    expected['spring']['profiles'] = { ...(expected['spring']['profiles'] ?? {}), group: Object.fromEntries(groups) };
    if (!isDeepStrictEqual(parse(next), expected)) return null;
    out[mainName] = next;
  }
  return { files: out, changed: Object.keys(out), notes };
}

/** `[a, b]`, `- a`, or `a, b`; null for anything else. */
function profileNames(node: unknown): string[] | null {
  if (isSeq(node)) {
    const names = node.items.map((item) => (isScalar(item) ? String(item.value ?? '').trim() : null));
    return names.every((name) => name !== null) ? (names as string[]).filter((name) => name !== '') : null;
  }
  if (isScalar(node)) {
    return String(node.value ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name !== '');
  }
  return null;
}

const indentOf = (line: string) => line.length - line.trimStart().length;
const isContent = (line: string) => line.trim() !== '' && !line.trimStart().startsWith('#');

/** The line of a block-style key at `path`, found by walking indentation; null when absent. */
function keyLine(lines: string[], path: string[]): number | null {
  let from = 0;
  let to = lines.length;
  let parentIndent = -1;
  let at: number | null = null;
  for (const key of path) {
    at = null;
    for (let i = from; i < to; i += 1) {
      const line = lines[i]!;
      if (!isContent(line)) continue;
      const indent = indentOf(line);
      if (indent <= parentIndent) break;
      if (new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:`).test(line)) {
        at = i;
        break;
      }
    }
    if (at === null) return null;
    parentIndent = indentOf(lines[at]!);
    from = at + 1;
    to = blockEnd(lines, at);
  }
  return at;
}

/** One past the last line of the block a key opens: every following line indented deeper, comments included. */
function blockEnd(lines: string[], start: number): number {
  const indent = indentOf(lines[start]!);
  let end = start + 1;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim() === '') continue;
    if (indentOf(line) <= indent) break;
    end = i + 1;
  }
  return end;
}

function removeKey(lines: string[], path: string[]): string[] | null {
  const at = keyLine(lines, path);
  if (at === null) return null;
  return [...lines.slice(0, at), ...lines.slice(blockEnd(lines, at))];
}

/** A key with nothing under it but comments. */
function isEmptyBlock(lines: string[], path: string[]): boolean {
  const at = keyLine(lines, path);
  if (at === null) return false;
  if (!/:\s*(#.*)?$/.test(lines[at]!)) return false;
  return !lines.slice(at + 1, blockEnd(lines, at)).some(isContent);
}

/** Insert `group:` at the end of spring.profiles, creating either key where it is missing. */
function addGroups(lines: string[], groups: Map<string, string[]>): string[] {
  const unit = indentUnit(lines);
  const block = (indent: number) => [
    `${' '.repeat(indent)}group:`,
    ...[...groups].flatMap(([profile, names]) => [`${' '.repeat(indent + unit)}${profile}:`, ...names.map((name) => `${' '.repeat(indent + 2 * unit)}- ${name}`)]),
  ];
  const profiles = keyLine(lines, ['spring', 'profiles']);
  if (profiles !== null) {
    const end = lastContent(lines, profiles);
    return [...lines.slice(0, end), ...block(indentOf(lines[profiles]!) + unit), ...lines.slice(end)];
  }
  const spring = keyLine(lines, ['spring']);
  if (spring !== null) {
    const indent = indentOf(lines[spring]!) + unit;
    return [...lines.slice(0, spring + 1), `${' '.repeat(indent)}profiles:`, ...block(indent + unit), ...lines.slice(spring + 1)];
  }
  const trailing = lines.at(-1) === '' ? [''] : [];
  return [...lines.slice(0, lines.length - trailing.length), 'spring:', `${' '.repeat(unit)}profiles:`, ...block(2 * unit), ...trailing];
}

/** One past the last non-comment line of a key's block, so the next key's comments stay with it. */
function lastContent(lines: string[], start: number): number {
  let end = start + 1;
  for (let i = start + 1; i < blockEnd(lines, start); i += 1) if (isContent(lines[i]!)) end = i + 1;
  return end;
}

function indentUnit(lines: string[]): number {
  const indents = lines.filter(isContent).map(indentOf).filter((indent) => indent > 0);
  return indents.length === 0 ? 2 : Math.min(...indents);
}

