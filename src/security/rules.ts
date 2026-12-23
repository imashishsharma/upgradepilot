/**
 * Security rules over source and configuration text.
 *
 * Each rule states something that is true of a line in a file — "this line
 * assigns a private key", "this query is built by concatenating a variable" —
 * and cites the file and line. Whether it is exploitable depends on things no
 * reader of the text can know, and the finding says so where it matters. The
 * patterns are precise rather than broad: a scanner that cries wolf is turned
 * off, and then it finds nothing.
 *
 * A secret's value is never written anywhere: not to the finding, not to the
 * report. Only its first characters and its length, enough to find it.
 */

export type Severity = 'high' | 'medium' | 'low';
/** fixable: a change that cannot alter behaviour. decision: a change only a person should choose. review: read it. */
export type Disposition = 'fixable' | 'decision' | 'review';

export interface SecurityRule {
  id: string;
  title: string;
  category: 'secret' | 'config' | 'injection' | 'crypto' | 'frontend';
  disposition: Disposition;
  /** Which files the rule reads. */
  files: RegExp;
  /** Matches one line; returns the matched value when there is one worth masking. */
  match: (line: string, context: LineContext) => { value?: string | undefined; note?: string | undefined } | null;
  severity: (context: LineContext) => Severity;
  why: string;
  fix: string;
}

export interface LineContext {
  path: string;
  /** A config file for a production-like profile (prod, stage, live, release), or a base file. */
  production: boolean;
  /** The whole file, for rules that need a second line to agree. */
  text: string;
}

export interface SecurityHit {
  rule: SecurityRule;
  path: string;
  line: number;
  severity: Severity;
  /** The line with any secret masked, trimmed. */
  excerpt: string;
  note?: string;
}

const CONFIG = /(^|\/)(application|bootstrap)[\w.-]*\.(ya?ml|properties)$|\.env(\.[\w-]+)?$/;
const JAVA = /\.(java|kt)$/;
const TS = /\.(ts|js|tsx|jsx)$/;
const SOURCE_OR_CONFIG = /\.(java|kt|ts|tsx|js|jsx|py|go|rb|cs|ya?ml|properties|json|xml|env|sh)$|\.env(\.[\w-]+)?$/;

/** A config value that is a reference, not a literal: ${...}, an empty string, an <angle> placeholder. */
function placeholder(value: string): boolean {
  const v = value.trim().replace(/^["']|["']$/g, '');
  return v === '' || /^\$\{[^}]+\}$/.test(v) || /^<[^>]+>$/.test(v) || /^(changeme|change-me|xxx+|\*+|null|none|todo)$/i.test(v);
}

export function mask(value: string): string {
  const v = value.trim().replace(/^["']|["']$/g, '');
  return `${v.slice(0, 4)}… (${v.length} characters)`;
}

const always = (severity: Severity) => () => severity;
const byProfile = (prod: Severity, other: Severity) => (context: LineContext) => (context.production ? prod : other);

export const RULES: SecurityRule[] = [
  // ------------------------------------------------------------ secrets
  {
    id: 'secret-private-key',
    title: 'A private key is committed',
    category: 'secret',
    disposition: 'decision',
    files: SOURCE_OR_CONFIG,
    // The value is everything after the marker, so nothing of the key itself
    // reaches the excerpt (a JSON service-account file has it on one line).
    match: (line) => {
      const m = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----(.*)$/.exec(line);
      return m ? (m[1]!.trim() ? { value: m[1]! } : {}) : null;
    },
    severity: always('high'),
    why: 'Anyone with read access to the repository, or to any copy of it, holds this key.',
    fix: 'Rotate the key, then load it from a secret store or the environment, and remove it from history.',
  },
  {
    id: 'secret-cloud-key',
    title: 'A cloud or platform credential is committed',
    category: 'secret',
    disposition: 'decision',
    files: SOURCE_OR_CONFIG,
    match: (line) => {
      const m =
        /\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/.exec(line) ??
        /\b(gh[pousr]_[A-Za-z0-9]{36,})\b/.exec(line) ??
        /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/.exec(line) ??
        /\b((?:sk|rk)_live_[0-9a-zA-Z]{20,})\b/.exec(line);
      return m ? { value: m[1]! } : null;
    },
    severity: always('high'),
    why: 'A live credential in the repository gives its holder the same access as the application.',
    fix: 'Revoke and rotate it now, then read it from the environment or a secret store.',
  },
  {
    id: 'secret-test-payment-key',
    title: 'A test-mode payment key is committed',
    category: 'secret',
    disposition: 'decision',
    files: SOURCE_OR_CONFIG,
    match: (line) => {
      const m = /\b((?:sk|rk)_test_[0-9a-zA-Z]{20,})\b/.exec(line);
      return m ? { value: m[1]! } : null;
    },
    severity: always('low'),
    why: 'Test keys cannot move money, but they expose the test account and its data.',
    fix: 'Move it to the environment for consistency with the live key.',
  },
  {
    id: 'secret-jwt',
    title: 'The JWT signing secret is in configuration',
    category: 'secret',
    disposition: 'decision',
    files: CONFIG,
    match: (line) => {
      const m = /^\s*(?:base64-secret|jwt[-_.]?secret|jwt[-_.]?signing[-_.]?key)\s*[:=]\s*["']?([A-Za-z0-9+/=_-]{24,})["']?\s*$/i.exec(line);
      return m && !placeholder(m[1]!) ? { value: m[1]! } : null;
    },
    severity: byProfile('high', 'medium'),
    why:
      'Whoever has this secret can sign tokens the application accepts as any user, including administrators.',
    fix: 'Rotate it and read it from the environment (`${JWT_SECRET}`); every issued token becomes invalid when it changes.',
  },
  {
    id: 'secret-config-password',
    title: 'A password or secret is written in configuration',
    category: 'secret',
    disposition: 'decision',
    files: CONFIG,
    match: (line) => {
      const m = /^\s*([\w.-]*(?:password|passwd|secret|client-secret|api-?key|auth-?token|access-?key))\s*[:=]\s*(.+?)\s*$/i.exec(line);
      if (!m || /base64-secret|jwt/i.test(m[1]!)) return null; // the JWT rule's
      const value = m[2]!;
      if (placeholder(value) || value.length < 6 || /^\$\{/.test(value)) return null;
      return { value };
    },
    severity: byProfile('high', 'low'),
    why: 'A credential in a committed file is readable by everyone with access to the repository or its history.',
    fix: 'Read it from the environment (`${NAME}`) and rotate it; keep only placeholders in the file.',
  },

  // ------------------------------------------------------------ configuration
  {
    id: 'config-cors-credentials-any-origin',
    title: 'CORS accepts credentialed requests from any origin',
    category: 'config',
    disposition: 'decision',
    files: CONFIG,
    match: (line, context) =>
      /^\s*allowed-origins\s*:\s*["']?\*["']?\s*$/.test(line) && /^\s*allow-credentials\s*:\s*true\b/m.test(context.text) ? {} : null,
    severity: byProfile('high', 'low'),
    why:
      'Any website a signed-in user visits can call this API with their cookies or credentials and read the answers.',
    fix: 'List the origins that need access, per environment, instead of `*`.',
  },
  {
    id: 'config-actuator-exposed',
    title: 'Every Actuator endpoint is exposed over HTTP',
    category: 'config',
    disposition: 'decision',
    files: CONFIG,
    match: (line) => (/^\s*(?:management\.endpoints\.web\.exposure\.)?include\s*[:=]\s*["']?\*["']?\s*$/.test(line) ? {} : null),
    severity: byProfile('medium', 'low'),
    why: 'Actuator endpoints such as env, heapdump and configprops reveal configuration, secrets and memory contents.',
    fix: 'Expose only what monitoring needs (e.g. `health,info,prometheus`) and secure the rest.',
  },
  {
    id: 'config-h2-console',
    title: 'The H2 web console is enabled',
    category: 'config',
    disposition: 'decision',
    files: CONFIG,
    match: (line, context) =>
      /^\s*(?:spring\.h2\.console\.)?enabled\s*[:=]\s*true\b/.test(line) && /h2/.test(context.text) && /console/.test(context.text) ? {} : null,
    severity: byProfile('high', 'low'),
    why: 'The H2 console gives full database access, and has had remote code execution vulnerabilities.',
    fix: 'Enable it only in a local development profile.',
  },
  {
    id: 'config-stacktrace',
    title: 'Error responses include stack traces',
    category: 'config',
    disposition: 'fixable',
    files: CONFIG,
    match: (line) => (/^\s*(?:server\.error\.)?include-stacktrace\s*[:=]\s*always\b/.test(line) ? {} : null),
    severity: byProfile('medium', 'low'),
    why: 'Stack traces in responses show attackers the code paths, libraries and versions behind the API.',
    fix: 'Set `include-stacktrace: never` in production profiles.',
  },

  // ------------------------------------------------------------ injection
  {
    id: 'injection-sql-concatenation',
    title: 'A SQL query is built by string concatenation',
    category: 'injection',
    disposition: 'review',
    files: JAVA,
    match: (line) => {
      const call = /\b(createNativeQuery|createQuery|executeQuery|executeUpdate|execute|prepareStatement|queryForObject|queryForList|queryForMap|query|update)\s*\(\s*("(?:[^"\\]|\\.)*"\s*\+\s*[A-Za-z_]|[A-Za-z_][\w.]*\s*\+\s*")/.exec(line);
      if (!call) return null;
      // Only SQL: the literal must look like a statement.
      return /"\s*(select|insert|update|delete|merge|with|from|where|and|or|order by|set)\b/i.test(line) ? { note: call[1] } : null;
    },
    severity: always('medium'),
    why:
      'If any concatenated part comes from a request, an attacker can change the query (SQL injection): read, change or delete data.',
    fix: 'Use bind parameters (`:name` or `?`) for every value; build only identifiers from a fixed allow-list.',
  },

  // ------------------------------------------------------------ cryptography
  {
    id: 'crypto-no-op-password-encoder',
    title: 'Passwords are stored without hashing',
    category: 'crypto',
    disposition: 'decision',
    files: JAVA,
    match: (line) => (/\bNoOpPasswordEncoder\b/.test(line) && !/^\s*(import|\/\/|\*)/.test(line) ? {} : null),
    severity: always('high'),
    why: 'Anyone who reads the user table reads every password.',
    fix: 'Use BCryptPasswordEncoder or a DelegatingPasswordEncoder, and rehash on next login.',
  },
  {
    id: 'crypto-trust-all',
    title: 'TLS certificates or host names are not verified',
    category: 'crypto',
    disposition: 'decision',
    files: JAVA,
    match: (line) =>
      /checkServerTrusted\s*\([^)]*\)\s*(?:throws\s+[\w.,\s]+)?\{\s*\}/.test(line) ||
      /\(\s*\w+\s*,\s*\w+\s*\)\s*->\s*true\b/.test(line) && /HostnameVerifier|hostnameVerifier/.test(line)
        ? {}
        : null,
    severity: always('high'),
    why: 'Outgoing HTTPS calls accept any certificate, so anyone on the network path can read and alter them.',
    fix: 'Remove the custom trust manager or host-name verifier; import the needed CA into a trust store instead.',
  },
  {
    id: 'crypto-weak-hash',
    title: 'MD5 or SHA-1 is used',
    category: 'crypto',
    disposition: 'review',
    files: JAVA,
    match: (line) => {
      const m = /MessageDigest\.getInstance\(\s*"(MD5|SHA-?1)"\s*\)|DigestUtils\.(md5|sha1)\w*\(/i.exec(line);
      return m ? { note: (m[1] ?? m[2])!.toUpperCase() } : null;
    },
    severity: always('low'),
    why: 'Both are broken for security purposes; fine for a checksum, not for passwords, signatures or tokens.',
    fix: 'Use SHA-256 or stronger where the hash protects anything; bcrypt/argon2 for passwords.',
  },
  {
    id: 'crypto-insecure-random',
    title: 'A predictable random generator makes security values',
    category: 'crypto',
    disposition: 'fixable',
    files: JAVA,
    match: (line, context) =>
      /\bnew\s+Random\s*\(/.test(line) && /(token|otp|password|secret|nonce|salt|reset|verification|code)/i.test(`${context.path}\n${line}`)
        ? {}
        : null,
    severity: always('medium'),
    why: 'java.util.Random is predictable: codes, tokens or passwords made with it can be guessed.',
    fix: 'Use java.security.SecureRandom (a drop-in replacement for these uses).',
  },

  // ------------------------------------------------------------ front end
  {
    id: 'frontend-bypass-sanitizer',
    title: "Angular's HTML sanitiser is bypassed",
    category: 'frontend',
    disposition: 'review',
    files: TS,
    match: (line) => {
      const m = /\bbypassSecurityTrust(Html|Script|Url|ResourceUrl|Style)\s*\(/.exec(line);
      return m ? { note: m[1] } : null;
    },
    severity: always('medium'),
    why: 'If the value can contain user input, a script can run in other users\' sessions (cross-site scripting).',
    fix: 'Sanitise the value (DomSanitizer.sanitize) or render it as text; bypass only constants.',
  },
  {
    id: 'frontend-eval',
    title: 'Code is built from strings at run time (eval)',
    category: 'frontend',
    disposition: 'review',
    files: TS,
    match: (line) => (/(^|[^.\w])eval\s*\(|\bnew\s+Function\s*\(/.test(line) && !/^\s*(\/\/|\*)/.test(line) ? {} : null),
    severity: always('medium'),
    why: 'Any input that reaches it runs as code in the user\'s browser.',
    fix: 'Replace with explicit logic or JSON.parse for data.',
  },
];

/** Production-like by its name: prod, stage, live, release, or a base file every profile inherits. */
export function productionConfig(path: string): boolean {
  const name = path.split('/').pop() ?? path;
  if (/(^|[-_.])(prod|production|stage|staging|live|release|pre-?prod)([-_.]|$)/i.test(name)) return true;
  if (/(^|[-_.])(dev|local|test|tc|it|e2e|sample|example|demo)([-_.]|$)/i.test(name)) return false;
  return /^(application|bootstrap)\.(ya?ml|properties)$/.test(name);
}

/** Every hit in one file. */
export function scanText(path: string, text: string): SecurityHit[] {
  const hits: SecurityHit[] = [];
  const context: LineContext = { path, production: productionConfig(path), text };
  const lines = text.split(/\r?\n/);
  for (const rule of RULES) {
    if (!rule.files.test(path)) continue;
    lines.forEach((line, index) => {
      if (line.length > 2000) return;
      const found = rule.match(line, context);
      if (!found) return;
      const masked = found.value ? line.replace(found.value, mask(found.value)) : line;
      // Belt and braces for every rule: no long base64 or hex run survives into
      // an excerpt, whatever matched.
      const excerpt = masked.replace(/[A-Za-z0-9+/=_\\-]{40,}/g, (run) => mask(run)).trim().slice(0, 240);
      hits.push({
        rule,
        path,
        line: index + 1,
        severity: rule.severity(context),
        excerpt,
        ...(found.note ? { note: found.note } : {}),
      });
    });
  }
  // A line a specific secret rule names is not also a generic "password in config".
  const named = new Set(hits.filter((hit) => hit.rule.category === 'secret' && hit.rule.id !== 'secret-config-password').map((hit) => hit.line));
  return hits.filter((hit) => hit.rule.id !== 'secret-config-password' || !named.has(hit.line));
}
