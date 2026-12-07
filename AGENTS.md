# pi-vibe-acp

## Overview

Mistral Vibe provider and delegation tool, packaged as an Oh My Pi (`omp`) extension.

## Commands

- Install deps: `bunx npm@11 install --ignore-scripts`
- Typecheck: `./node_modules/.bin/tsc --noEmit --pretty false`
- Unit tests (Bun): `bun test tests/*.test.ts`
- OMP CLI integration (Bun-only): `bun test ./tests/pi-context.integration.ts`
- Load directly: `omp --extension ./extensions/index.ts --no-session --mode rpc`

## Conventions

- Extension imports target canonical `@oh-my-pi/*` roots; bare `typebox` is the runtime schema exception. `package.json` uses the `omp.extensions` manifest key.
- Tests import shared compatibility shims from `tests/compat.ts`.
- Tool renderers return `{ render: () => lines }` rows; do not import `@oh-my-pi/pi-tui`.

## Gotchas

- `omp --plugin-dir` loads Claude-style plugin directories, not npm package manifests; use `omp plugin install` for the manifest and `--extension` to load the entry point.
- The compiled OMP loader serves canonical `@oh-my-pi/*` package roots only; runtime subpaths such as `@oh-my-pi/omptype/typebox` and `@oh-my-pi/pi-coding-agent/extensibility/legacy-*` need a plugin `node_modules`. Use bare `typebox` and vendor small helpers.
- OMP's CLI is Bun-only (`#!/usr/bin/env bun`), so the integration test is excluded from the Node CI glob.

## Decisions

- Keep static fallback models and refresh them with `fetchDynamicModels`; OMP has no provider auth-hide hook.
- Replace `model_select` with `before_agent_start`.
- Use bare `typebox` for runtime extension tool schemas; cast to `TSchema` from `@oh-my-pi/omptype/typebox` for typechecking.
- The Containerfile copies `package.json` and `extensions/` from the build context into `/opt/omp-vibe-acp`; it does not clone upstream or install peer dependencies.
