# One repository for three projects

The three codebases live in one repository so they are easy to keep an eye on.
Nothing else changes: the console still deploys through Coolify, SCIF and telno
still deploy with their compose files, each keeps its own container, its own
login and its own database.

## What does not change

| | Stays as it is |
|---|---|
| Deployments | console via Coolify on `.52`; SCIF compose on `.52`; telno compose on `.53` |
| Containers | three, one per product, as today |
| Logins | console `admin`, SCIF `admin`/`dhunter`, telno `admin@innotel.us` — untouched |
| Databases | `console.db`, `telno.db`, SCIF's Postgres — untouched |
| Hostnames | all four, via the `.71` openresty front |
| Builds | telno's `deploy/build.sh`; console and SCIF build as they do now |

## Layout

Telno stays at the repository root, because its Dockerfile, `deploy/build.sh`
and every deployment path already point there. The other two arrived under
`apps/`, which touches nothing that already existed:

```text
telno/                 # as today: src/, web/, native/, deploy/, docs/
  apps/console/        # innotelinc/asterisk-console, history intact
  apps/scif/           # innotelinc/scif, history intact
```

## How they were imported

```bash
git subtree add --prefix apps/console https://github.com/innotelinc/asterisk-console.git main
git subtree add --prefix apps/scif    https://github.com/innotelinc/scif.git main
```

`git subtree` keeps each project's history under its prefix, so
`git log apps/console/…` still shows its own commits and `git log` at the root
shows the imports as two merge commits. The original repositories are untouched
and keep deploying; nothing was cut over.

To pull later work from one of them:

```bash
git subtree pull --prefix apps/console https://github.com/innotelinc/asterisk-console.git main
```

## Two mechanical consequences

- **Nested CI does not run.** GitHub only reads `.github/workflows/` at the
  repository root, so the workflows that came in under `apps/*/.github/` are
  inert. That is fine while each project still deploys from its own repository.
  If one of them should build from here instead, move its workflow to the root's
  `.github/workflows/` with a `paths:` filter (`apps/console/**`) and a
  `working-directory:`.
- **The telno image ignores `apps/`.** Its Dockerfile copies `src`, `web`,
  `scripts`, `deploy` and `docker` by name, and `.dockerignore` now excludes
  `apps` as well, so the imports neither enter the image nor slow the build
  context.

## If it does not suit

Both imported trees are self-contained. `git revert` of the two import commits
removes them again; the original repositories were never modified.
