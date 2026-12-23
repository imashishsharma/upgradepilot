/**
 * OpenRewrite downloads what a recipe needs (a Gradle distribution for
 * UpdateGradleWrapper, about 220 MB) into ~/.rewrite/remote, named by the
 * SHA-256 of the URL. Its own download gives up on a slow connection, and the
 * whole recipe fails with it: "Failed to download <url> to artifact cache".
 * Fetched here with no deadline and put where OpenRewrite looks, the retry
 * finds it and the recipe runs.
 */

import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export function rewriteCachePath(url: string, home: string = homedir()): string {
  return join(home, '.rewrite', 'remote', createHash('sha256').update(url).digest('hex'));
}

/** The artifacts a recipe run failed to download. */
export function failedArtifactDownloads(log: string): string[] {
  return [...new Set([...log.matchAll(/Failed to download (https?:\/\/\S+?) to artifact cache/g)].map((match) => match[1]!))];
}

export type Fetcher = (url: string) => Promise<{ ok: boolean; body: ReadableStream<Uint8Array> | null }>;

/** Download `url` into OpenRewrite's cache; true when it is there afterwards. */
export async function seedRewriteCache(url: string, fetcher: Fetcher = fetch as unknown as Fetcher, home: string = homedir()): Promise<boolean> {
  const target = rewriteCachePath(url, home);
  if (existsSync(target)) return true;
  mkdirSync(dirname(target), { recursive: true });
  const partial = `${target}.part`;
  try {
    const response = await fetcher(url);
    if (!response.ok || response.body === null) return false;
    await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(partial));
    renameSync(partial, target);
    return true;
  } catch {
    rmSync(partial, { force: true });
    return false;
  }
}

/**
 * The Gradle wrapper's own cache: ~/.gradle/wrapper/dists/<name>/<hash>/<name>.zip,
 * where <hash> is the MD5 of the distribution URL in base 36 (Gradle's
 * PathAssembler). A zip found there is unpacked instead of downloaded. The
 * wrapper gives up after its networkTimeout (10 s by default) and tries only
 * the first address a host resolves to; fetched here, the retry needs neither.
 */
export function gradleWrapperZipPath(url: string, gradleUserHome: string = join(homedir(), '.gradle')): string {
  const file = url.split('/').pop()!;
  const name = file.replace(/\.zip$/, '');
  const hash = BigInt(`0x${createHash('md5').update(url).digest('hex')}`).toString(36);
  return join(gradleUserHome, 'wrapper', 'dists', name, hash, file);
}

/** Distributions the wrapper failed to download, from its "Downloading from <url> failed" line. */
export function failedWrapperDownloads(log: string): string[] {
  return [...new Set([...log.matchAll(/Downloading from (https?:\/\/\S+?\.zip) failed/g)].map((match) => match[1]!))];
}

/** Put a wrapper distribution where the wrapper looks; true when it is there afterwards. */
export async function seedGradleWrapper(url: string, fetcher: Fetcher = fetch as unknown as Fetcher, gradleUserHome?: string): Promise<boolean> {
  const target = gradleWrapperZipPath(url, gradleUserHome);
  if (existsSync(target)) return true;
  mkdirSync(dirname(target), { recursive: true });
  // A failed attempt leaves its lock and partial file; the wrapper would wait on them.
  rmSync(`${target}.part`, { force: true });
  rmSync(`${target}.lck`, { force: true });
  const partial = `${target}.upgradepilot`;
  try {
    const response = await fetcher(url);
    if (!response.ok || response.body === null) return false;
    await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(partial));
    renameSync(partial, target);
    return true;
  } catch {
    rmSync(partial, { force: true });
    return false;
  }
}
