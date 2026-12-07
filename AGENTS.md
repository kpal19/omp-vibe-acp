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

- Extension imports target `@oh-my-pi/*`; `package.json` uses the `omp.extensions` manifest key.
- Tests import shared compatibility shims from `tests/compat.ts`.
- Tool renderers return `{ render: () => lines }` rows; do not import `@oh-my-pi/pi-tui`.

## Gotchas

- `omp --plugin-dir` loads Claude-style plugin directories, not npm package manifests; use `omp plugin install` for the manifest and `--extension` to load the entry point.
- The OMP extension loader cannot resolve package subpaths such as `@oh-my-pi/pi-agent-core/tokenizer`; import the package root instead.
- OMP's CLI is Bun-only (`#!/usr/bin/env bun`), so the integration test is excluded from the Node CI glob.

## Decisions

- Keep static fallback models and refresh them with `fetchDynamicModels`; OMP has no provider auth-hide hook.
- Replace `model_select` with `before_agent_start`.
- Use `@oh-my-pi/omptype/typebox` for extension tool schemas.
