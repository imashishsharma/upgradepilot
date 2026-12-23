# ADR-0048: The overview: a page for the person who decides, built only from facts

- Status: accepted
- Date: 2026-12-23
- Milestone: M15 (reports worth reading)

## Context

The report opened on a technical summary and a ranked findings list. On two
real applications its top findings were mostly noise:

- co-change between Liquibase changelogs that a sweeping edit touched;
- schema drift that misread `@ElementCollection` and Liquibase views;
- 136 "unbounded subscription" warnings, almost all HTTP calls or router
  observables that complete by themselves.

Each of those is fixed with a test. That still left the question a CTO or
engineering manager brings to the report unanswered: what is this, how
current is it, and what should worry me?

## Decision

A new first tab, **Overview**, is built by `src/analysis/overview.ts` and
rendered by `src/present/overview-html.ts`. It has:

1. **A verdict.** Three or four sentences assembled from counts in the store
   (source files, endpoints, tables, routes, active authors, recent commits)
   and from the stack's support state.
2. **At most five risks.** Each has a level, why it matters to the business,
   its evidence, a next step, and the tab with the detail. A risk is shown
   only when its evidence exists. They are, in order:
   - committed credentials, known-vulnerable dependencies, and risky
     production configuration (ADR-0049);
   - frameworks past their vendor's free support;
   - a single active maintainer, or hot files one person owns;
   - large package cycles;
   - component memory leaks;
   - mapping/migration disagreements.
3. **How current the stack is.** Framework versions come from the build
   files. Support dates come from **endoflife.date**, generated into
   `src/analysis/lifecycle-data.ts` by a script, not typed by hand, and cited
   with their retrieval date wherever they are used. A version range such as
   `engines.node: ">=8.9"` is not a running version and is not read.
4. **Upgrade readiness.** What `upgrade plan` expects to break, and the
   commands that do the upgrade.

No model writes any of it, and the page says so.

## Alternatives considered

- **An LLM-written executive summary.** It reads better, but it is exactly
  the confidently wrong prose this project exists to avoid. The sentences
  here are templates over facts.
- **Fetching lifecycle data at report time.** The report must work offline.
  A dated table that names its source and retrieval date is honest about how
  old it is. A refresh is a regeneration and a release.

## Consequences

- The lifecycle table ages. It is regenerated per release; the report states
  its date, and the test that pins Angular 13 as nine lines behind will fail
  when the table changes, as a reminder.
- "One person made every commit" is a strong statement. It is counted from
  git authorship over six months, with aliases folded by lower-cased email.
  A team that commits through one bot account will see it.
