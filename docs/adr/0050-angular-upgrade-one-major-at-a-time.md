# ADR-0050: Angular upgrades, one major at a time, with the registry as the source of truth

- Status: accepted
- Date: 2026-12-23
- Milestone: M17 (Angular upgrade)

## Context

The upgrade agent (ADR-0047) moves Spring Boot. The same codebases carry
Angular front ends that are as old, and that are harder to move:

- Angular supports `ng update` across one major at a time.
- Each major runs on its own range of Node versions.
- Every third-party Angular library pins Angular through its peer ranges,
  and `ng update` moves none of them.

On a real application, an Angular 13 front end had about thirty such
libraries, Angular Material three majors behind core, and three libraries
whose maintainers stopped before Angular 14.

## Decision

`upgradepilot upgrade plan|run --to angular@<major>` works one major at a
time, on a branch. Each hop:

1. **Runs on the right Node.** This is the oldest installed Node that both
   the old and the new `@angular/core` accept, read from each release's
   `engines.node`. When none is installed, the hop stops and names the
   version to install.
2. **Runs `ng update`** for core, the CLI, and Material and the CDK when
   they are in step with core. Their migrations run, and the result is
   committed on its own.
3. **Moves each third-party library** to the lowest release whose
   `@angular/*` peer ranges admit the new Angular. The lowest is the
   smallest change that the facts allow. A Material line that lagged behind
   core is moved and its skipped migrations are run with
   `ng update --migrate-only --from --to`.
4. **Builds and tests.**
   - Errors are parsed from the webpack and esbuild builders, tsc and Sass,
     each with its file and line. The build counts as failed on any parsed
     error, because `ng build` can exit 0 on some failures.
   - Tests run through the project's own Karma config, wrapped (not
     edited) with a reporter that writes each spec's result. Jest and Vitest
     run with their JSON reporters.
5. **Fixes, then judges.**
   - An error inside a library's own files means a newer release of that
     library. The fix moves it to the newest release that admits the new
     Angular.
   - Errors in the application's source go to the AI fixer, only with
     `--ai claude-code`. The guardrails of ADR-0047 apply, extended to
     `xit`, `.skip`, `.only` and deleted spec files.
   - A change is kept only if the build passes, or has strictly fewer
     errors, and no test that passed at baseline fails.

A hop ends green, and the next begins, or it stops with what is left, cited.

### The registry is the source of truth

Which releases exist, what each one's peer ranges admit, and which Node
each one needs: all of these come from the npm registry the project
installs from (`.npmrc`, `.yarnrc`), at run time. No compatibility table is
written into upgradepilot. It would be stale within one Angular release.
Only package names leave the machine. The install itself needs the
registry anyway.

### Held libraries

A library with no release admitting the new Angular is **held**: left as it
is, named in the plan and the report, and judged by the build. Peer ranges
are often stale, and a held library frequently still works. When the
build breaks inside one, the hop stops: replacing a library is a decision.

### No tests, no pretence

When the project's tests do not run at baseline, only the build vouches for
each hop. The report says so at the top, rather than calling the upgrade
verified.

## Alternatives considered

- **One jump straight to the target.** `ng update` refuses it, and the
  migrations of skipped majors would never run.
- **A hand-maintained Angular/Node/TypeScript table.** It is wrong for
  every release after it is written; `engines` and `peerDependencies` say
  the same thing, authoritatively, per release.
- **The newest release of each library.** It is often a larger change than
  the hop needs and asks for a newer RxJS or TypeScript. The lowest
  admitting release keeps each hop small. The newest is used only when the
  build fails inside the library.
- **Writing `--legacy-peer-deps` into `.npmrc`.** It changes every
  developer's install. Installs here use it only when npm refuses a held
  library's peer range, and the report says so.

## Consequences

- An upgrade of many majors is many hops. Each is a few installs and
  builds, so a run takes an hour or more. A hop's commits are separate,
  which makes review practical.
- React (M18) will use the same machinery: project facts, Node runtimes,
  registry, build-output parsing, test results, judging. Only the hop
  changes, from codemods instead of `ng update`. The loop's Angular-specific
  parts will move behind an interface then, once there are two
  implementations to shape it.
