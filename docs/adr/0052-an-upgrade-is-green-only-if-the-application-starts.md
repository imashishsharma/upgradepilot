# ADR-0052: An upgrade is green only if the application starts

- Status: accepted
- Date: 2026-12-24
- Milestone: M15 (reports), upgrade agent

## Context

The upgrade agent (ADR-0047) judged a run by two things: the build, and the
baseline's tests. On a large private JHipster application moved from Spring
Boot 2.2 to 4.2, both came back green except for one CORS decision. The
application still did not start.

Spring Boot 2.4 made `spring.profiles.include` invalid in a profile-specific
file such as `application-dev.yml`. Every environment's file had one. The
tests never load those profiles, so nothing in the build or the tests saw it.

The security fixer had already met this gap: three dependency pins broke
start-up behind a green build. ADR-0049 answered it with an opt-in start check.

## Decision

`upgrade run` takes the same opt-in check:
- `--start <command>`
- `--start-url <url>`
- `--start-timeout <minutes>`

The check runs once the build is green and nothing is left but decisions. It
uses the target JDK, runs the command the user gave, and waits until the URL
answers with a status below 500.

When the start fails:
- What the log said becomes a failure like any other. It is categorised, so
  known fixes and the AI can work on it.
- A start that fails scores worse than one that succeeds, so a fix that makes
  it start is progress.
- A run is `parity` only if the start succeeded.

Without `--start`, the report says plainly that start-up was not checked.

The first category this created is `profile-specific-config`. Its known fix
moves `include` to `spring.profiles.group.<profile>` on `application.yml`,
which is the documented replacement. It removes `spring.profiles.active` from
a profile-specific file, because Spring Boot already ignored it there; the
report says so.

The fix edits only those lines. It re-parses every file it wrote, and it
refuses the change unless the result is exactly the intended one: the
original data without those keys, plus the groups. This rules out a YAML
library's re-rendering, which moved comments and requoted values on a real
file.

## Alternatives considered

- **Always try to start the application.** Rejected: only the project knows
  how it starts locally (a profile, a local database, an override). A guess
  that fails would read as the upgrade's failure.
- **Write the YAML back through the YAML library.** Rejected: it re-rendered
  about 40 lines of each real file (comments re-indented, spacing and quotes
  changed). A known fix must change nothing it does not mean to.
- **Leave start-up to the reviewer.** Rejected: the run would report green on
  an application that cannot boot.

## Consequences

- A run with `--start` takes one start per evaluation that reaches the check.
  That adds about a minute on a large application.
- Start-up failures that are not configuration go to the AI fixer like build
  errors. Their evidence is the log's `Caused by` lines.
- The start command runs with the target JDK first on the PATH.
