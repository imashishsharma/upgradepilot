# ADR-0051: React upgrades, and one loop for every JS framework

- Status: accepted
- Date: 2026-12-24
- Milestone: M18 (React upgrade)

## Context

ADR-0050 built the Angular upgrade and left its loop Angular-shaped on
purpose, until a second framework could show which parts were really
Angular. React is that second framework. Its majors move differently:
- No `ng update` exists.
- React publishes no `engines` field.
- Its migrations are codemods published by the React team, not schematics.
- Create React App runs Jest inside `react-scripts`.

## Decision

### One loop, a framework adapter each

`runJsUpgrade(framework, options)` owns everything the two share:
- the baseline;
- the choice of Node, including ranges learned from an install that refuses one;
- moving third-party libraries by their peer ranges, with scoped siblings together;
- build and test;
- known fixes, then the opt-in AI;
- judging;
- the report.

A `Framework` supplies only:
- how to plan its hops;
- how the hop moves the framework itself;
- how the project builds;
- which release of a library is newest for the hop;
- the AI brief;
- any exact repairs it knows.

### A React hop

1. **The React set moves to the next major:** `react`, `react-dom`,
   `react-test-renderer`, `react-is` and their `@types`.
2. **The React team's codemods run,** pinned like the OpenRewrite recipes:
   - `types-react-codemod` presets for 18 and 19 when the project uses
     TypeScript;
   - the `react/19/migration-recipe` for 19.

   They run with no approval to send code anywhere.
3. **React 18's root API is rewritten by upgradepilot itself.**
   `ReactDOM.render` becomes `createRoot(...).render`, and `hydrate` becomes
   `hydrateRoot`. The rewrite reads the file with the TypeScript parser. A
   call with a callback argument is left alone: `createRoot` has no
   equivalent, and moving the callback to an effect changes timing.
4. **Libraries tied to `react` or `react-dom`** move to the lowest release
   whose peer ranges admit the new React. Next.js and `react-scripts` are
   never moved as companions: each has its own upgrade path.
5. **The project builds the way its own `build` script says,** with
   `CI=false`. Create React App fails a CI build on lint warnings, and the
   project's own build is the judge.
6. **Node:** React declares no `engines`, so a hop runs on the project's own
   range (`.nvmrc`, `engines.node`), preferring the Node the developer runs.

## Alternatives considered

- **A second, React-specific loop.** Every fix to the Angular loop would then
  have to be made twice. Three found on real runs already were: engine
  ranges, reinstalling after a reset, scoped siblings.
- **Running the codemods with `--approve` or `--allow-ai`.** That would let a
  registry workflow run shell steps or send code to a model unattended. Not
  done. A codemod that needs approval fails, and the report says so.

## Consequences

- Create React App → Vite and Next.js majors fit the same adapter shape. The
  CRA → Vite transforms (`cra-vite.ts`) are written and tested. They are not
  wired into a command yet.
