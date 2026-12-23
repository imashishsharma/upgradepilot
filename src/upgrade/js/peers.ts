/**
 * Which release of a third-party library goes with a framework release, read
 * from the library's own peer ranges in the registry — ADR-0050. Shared by
 * the Angular and React hops: only which peers tie a library to the
 * framework, and what version each will have after the hop, differ.
 */

import semver from 'semver';

import { admits, releases, type Packument, type Release } from './registry.js';

export interface PeerRule {
  /** A peer that ties a library to the framework (`@angular/*`; `react`, `react-dom`). */
  tied: (peer: string) => boolean;
  /** The version that peer will have after the hop; null when it is not known (then it is not checked). */
  after: (peer: string) => string | null;
  /** Among the releases that fit, prefer one this accepts too (e.g. the installed RxJS). */
  prefer?: (release: Release) => boolean;
  /** Peer ranges of a chosen release the project does not meet yet, for the report. */
  alsoNeeds?: (release: Release) => string[];
  /** The peer named when a library is held. */
  main: string;
}

export type LibraryMove =
  | { kind: 'untied' }
  | { kind: 'fits' }
  | { kind: 'move'; to: string; alsoNeeds: string[] }
  | { kind: 'held'; peer: string };

function tiedPeers(release: Release, rule: PeerRule): Array<[string, string]> {
  return Object.entries(release.peerDependencies ?? {}).filter(([peer]) => rule.tied(peer));
}

/** Every tied peer of `release` admits that peer's version after the hop. */
export function admitsAfter(release: Release, rule: PeerRule): boolean {
  return tiedPeers(release, rule).every(([peer, range]) => {
    const version = rule.after(peer);
    return version === null || admits(range, version);
  });
}

/**
 * The lowest release at or above `installed` whose tied peers admit the
 * framework after the hop: the smallest change the facts allow. A library
 * whose installed release names no tied peer is not tied to the framework.
 */
export function moveFor(packument: Packument, installed: string, rule: PeerRule): LibraryMove {
  const now = packument.versions[installed];
  if (now === undefined || tiedPeers(now, rule).length === 0) return { kind: 'untied' };
  if (admitsAfter(now, rule)) return { kind: 'fits' };
  const later = releases(packument).filter((release) => semver.gte(release.version, installed) && admitsAfter(release, rule));
  const chosen = (rule.prefer ? later.find(rule.prefer) : undefined) ?? later[0];
  if (chosen === undefined) {
    const newest = releases(packument).at(-1);
    const peers = newest ? tiedPeers(newest, rule) : [];
    return { kind: 'held', peer: (peers.find(([peer]) => peer === rule.main) ?? peers[0])?.[1] ?? '' };
  }
  return { kind: 'move', to: chosen.version, alsoNeeds: rule.alsoNeeds?.(chosen) ?? [] };
}

/** The newest release whose tied peers admit the framework after the hop; null when none does. */
export function newestFor(packument: Packument, rule: PeerRule): Release | null {
  return releases(packument)
    .filter((release) => admitsAfter(release, rule))
    .at(-1) ?? null;
}
