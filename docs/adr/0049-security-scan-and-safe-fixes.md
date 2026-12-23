# ADR-0049: Security: scan code, config and dependencies; fix only what cannot change behaviour

- Status: accepted
- Date: 2026-12-23
- Milestone: M16 (security)

## Context

Security is what engineering leaders ask about first. The codebases this tool
targets carry old frameworks, committed credentials and permissive
configuration. A scanner earns attention only if what it says is true, and
it must never become a second place where secrets leak.

## Decision

### Scanning (`src/security/`)

- **Rules over text** (`rules.ts`). Each states something true of one line
  and cites file and line:
  - secrets: private keys, cloud and platform credentials, live and test
    payment keys, JWT signing secrets, passwords in config;
  - risky configuration: credentialed CORS from any origin, every Actuator
    endpoint exposed, the H2 console, stack traces in errors;
  - SQL built by concatenation, NoOp password encoding, trust-all TLS, weak
    hashes, `java.util.Random` making security values;
  - Angular sanitiser bypasses and `eval`.

  Patterns are precise rather than broad, and each rule's tests cover what it
  must *not* flag. Test code and generated files are not read: they hold fake
  secrets on purpose.
- **A secret's value is never written**: not to the finding, the store or the
  report. Only its first characters and its length appear. As a second guard,
  any 40-character base64 or hex run in an excerpt is masked too.
- **Severity follows the profile.** A credential in `application-prod.yml`, or
  in a base file every profile inherits, is high; the same in
  `application-dev.yml` is lower.
- **Dependencies** (`deps.ts`, `osv.ts`). Exact versions are read from the
  resolved classpath (jar paths in the Gradle or Maven cache) and from npm
  and yarn lockfiles, never from version ranges. They are looked up in OSV.
  npm build tooling (`dev: true`) is labelled development only and capped at
  medium.

### The network exception

Querying OSV at scan time was the user's choice, over an offline database.
It is the one network call outside the interpretation layer:

- Only package names and exact versions are sent: no code, no paths, no
  repository name.
- Each run announces it ("asking api.osv.dev about N dependencies").
- `--offline` or `UPGRADEPILOT_OFFLINE=1` skips it. The test suite runs
  offline, and bench never reaches the security step.

This relaxes CLAUDE.md's "no network" rule for the security layer only.
Extraction and history mining remain fully local.

### Fixing (`fix.ts`, `edits.ts`)

`upgradepilot security --fix` works on a new branch:

1. A baseline build and test run, with a check that already fails skipped, as
   the upgrade agent does.
2. Every safe fix applied at once:
   - a direct dependency bumped to its lowest version, in the same major line,
     that fixes every advisory — edited where the build declares it (literal,
     map style, a `gradle.properties` variable, a `<version>` or its
     property);
   - a transitive or BOM-managed dependency pinned to its fixed version (a
     Gradle `constraints` entry, or a Maven `<dependencyManagement>` entry
     placed before any BOM import), in the same major line;
   - stack traces off;
   - `SecureRandom` in place of `Random`.
3. A build. A fix set is kept only if the build passes and every test that
   passed before still passes. A failing set is split in halves until the
   culprit is isolated and rejected.
4. A pin is kept only if the re-resolved classpath shows the pinned version.
   Spring's dependency-management plugin, for one, can override a Gradle
   constraint without a build failing, and a pin that did nothing must not
   be reported as a fix.

Everything else becomes a decision in `SECURITY-FIXES.md`, with steps:
secrets (rotate first), CORS, Actuator, a BOM-managed or transitive version,
a new major version.

## Alternatives considered

- **An offline vulnerability database (OSV dump).** It fits the offline
  rule, but the user chose current data over that, at the cost of a scoped
  network call.
- **Letting the AI fixer attempt security fixes.** Tests rarely cover
  authorisation, so a green build would say little about whether a CORS or
  auth change is right. Those stay decisions.
- **Moving secrets to environment variables automatically.** It changes how
  the application is deployed, and it leaves the secret in history. Rotation
  comes first, and that is a person's job.

## Consequences

- Gradle's resolved classpath includes test-only jars, so a vulnerable test
  library is reported as if it shipped. To be separated when the init script
  writes the two classpaths apart.
- **A release family moves together.** Modules of one library at one
  version (one group, one version on the resolved classpath: Netty's,
  Jackson's, Spring's) all move to the highest fix any of them needs, or
  none do. Mixed module versions break at run time, and a test suite rarely
  notices. Found on a real run: per-artifact pins left one library's modules
  at four versions.
- A new minor line of Spring Boot or Spring Security is a decision even when
  it is in the same major: Boot's modules move with Boot, and Security's
  defaults decide who can access what.
