import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { failedArtifactDownloads, rewriteCachePath, seedRewriteCache } from '../src/upgrade/rewrite-cache.js';

describe("OpenRewrite's artifact cache", () => {
  it('names an artifact by the SHA-256 of its URL, as OpenRewrite does', () => {
    // A real cache entry: gradle-8.14.6-bin.zip, downloaded by UpdateGradleWrapper.
    expect(rewriteCachePath('https://downloads.gradle.org/distributions/gradle-8.14.6-bin.zip', '/h')).toBe(
      join('/h', '.rewrite', 'remote', '89093691db892ed688aaedb18fd2c00ded01350cad68ba60fdb659888208f11c'),
    );
  });

  it('reads the downloads a recipe gave up on, and fetches one into place', async () => {
    const log = '> java.lang.IllegalStateException: Failed to download https://downloads.gradle.org/distributions/gradle-8.14.9-all.zip to artifact cache\n';
    expect(failedArtifactDownloads(log)).toEqual(['https://downloads.gradle.org/distributions/gradle-8.14.9-all.zip']);
    const home = mkdtempSync(join(tmpdir(), 'upgradepilot-rw-'));
    const url = 'https://example.invalid/a.zip';
    const ok = await seedRewriteCache(url, async () => ({ ok: true, body: new Response('zip-bytes').body }), home);
    expect(ok).toBe(true);
    expect(readFileSync(rewriteCachePath(url, home), 'utf8')).toBe('zip-bytes');
    expect(await seedRewriteCache('https://example.invalid/missing.zip', async () => ({ ok: false, body: null }), home)).toBe(false);
  });
});
