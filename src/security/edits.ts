/**
 * Exact, minimal edits for security fixes: move one dependency's version where
 * the build declares it, or apply a drop-in code replacement. Each returns
 * null when the declaration is not where these readers look — then the fix is
 * a decision, never a guess at where the version lives.
 */

/** Gradle: a `group:artifact:version` literal, a map-style declaration, or the property the version reads. */
export function bumpGradle(
  script: string,
  properties: string | null,
  group: string,
  artifact: string,
  from: string,
  to: string,
): { script: string; properties: string | null } | null {
  const esc = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const literal = new RegExp(`(["'])${esc(group)}:${esc(artifact)}:${esc(from)}\\1`, 'g');
  if (literal.test(script)) return { script: script.replace(literal, (_m, q: string) => `${q}${group}:${artifact}:${to}${q}`), properties };

  const mapStyle = new RegExp(
    `(group\\s*:\\s*["']${esc(group)}["']\\s*,\\s*name\\s*:\\s*["']${esc(artifact)}["']\\s*,\\s*version\\s*:\\s*["'])${esc(from)}(["'])`,
    'g',
  );
  if (mapStyle.test(script)) return { script: script.replace(mapStyle, `$1${to}$2`), properties };

  // "group:artifact:${jackson_version}" or "...:$jackson_version": the property holds it.
  const viaVar = new RegExp(`["']${esc(group)}:${esc(artifact)}:\\$\\{?(\\w+)\\}?["']`).exec(script);
  if (viaVar && properties !== null) {
    const name = viaVar[1]!;
    const line = new RegExp(`^(\\s*${esc(name)}\\s*=\\s*)${esc(from)}\\s*$`, 'm');
    if (line.test(properties)) return { script, properties: properties.replace(line, `$1${to}`) };
  }
  return null;
}

/** Maven: the dependency's `<version>`, or the property it names. */
export function bumpMaven(pom: string, group: string, artifact: string, from: string, to: string): string | null {
  const blocks = [...pom.matchAll(/<dependency>[\s\S]*?<\/dependency>/g)];
  for (const block of blocks) {
    const text = block[0];
    if (!text.includes(`<groupId>${group}</groupId>`) || !text.includes(`<artifactId>${artifact}</artifactId>`)) continue;
    const version = /<version>\s*([^<]+?)\s*<\/version>/.exec(text)?.[1];
    if (version === from) {
      const edited = text.replace(`<version>${from}</version>`, `<version>${to}</version>`);
      return pom.slice(0, block.index) + edited + pom.slice(block.index! + text.length);
    }
    const property = /^\$\{([\w.-]+)\}$/.exec(version ?? '')?.[1];
    if (property) {
      const tag = new RegExp(`<${property.replace(/[.]/g, '\\.')}>\\s*${from.replace(/[.]/g, '\\.')}\\s*</${property.replace(/[.]/g, '\\.')}>`);
      if (tag.test(pom)) return pom.replace(tag, `<${property}>${to}</${property}>`);
    }
  }
  return null;
}

/** `include-stacktrace: always` → `never`, in one config file's text. */
export function hideStackTraces(text: string): string | null {
  const next = text.replace(/^(\s*(?:server\.error\.)?include-stacktrace\s*[:=]\s*)always\b/gm, '$1never');
  return next === text ? null : next;
}

/** `new Random(` → `new SecureRandom(` (a drop-in subclass), adding the import. */
export function secureRandom(source: string): string | null {
  if (!/\bnew\s+Random\s*\(/.test(source)) return null;
  let next = source.replace(/\bnew\s+Random\s*\(/g, 'new SecureRandom(');
  if (!/^import\s+java\.security\.SecureRandom;/m.test(next) && !/^import\s+java\.security\.\*;/m.test(next)) {
    next = /^package\s+[\w.]+;\s*$/m.test(next)
      ? next.replace(/^(package\s+[\w.]+;\s*)$/m, '$1\n\nimport java.security.SecureRandom;')
      : `import java.security.SecureRandom;\n${next}`;
  }
  return next;
}
