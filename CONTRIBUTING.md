# Contributing to Freelance

Thanks for your interest in contributing to Freelance! This document covers how to get set up and what to expect.

## Getting Started
```bash
git clone https://github.com/duct-tape-and-markdown/freelance.git
cd freelance
npm install
npm run build
npm test
```

Requires Node.js 22.12 or newer.

## Development Workflow

1. Create a branch from `main`
2. Make your changes
3. Run `npm run build` — must compile with zero errors
4. Run `npm test` — every test must pass. `npm run test:coverage` enforces the 90% line coverage threshold
5. Run `npx @dtmd/freelance validate templates/` — all starter templates must validate cleanly
6. Open a PR against `main`

## Project Structure

- `src/engine/` — Core traversal engine (gates, subgraphs, hooks, transitions)
- `src/schema/` — Zod schemas for graph definitions
- `src/state/` — Traversal store (JSON files under `.freelance/traversals/`)
- `src/memory/` — Knowledge graph store (SQLite under `.freelance/memory/`)
- `src/cli/` — CLI commands (init, validate, visualize, status, start, advance, inspect, reset, etc.)
- `templates/` — Starter workflow graphs
- `test/` — Test suites mirroring src/ structure

## Writing Workflow Graphs

Graphs are YAML files with the `.workflow.yaml` extension. Look at the starter templates in `templates/` for examples, or run `freelance guide` for the full schema. Validate your graphs with:
```bash
npx @dtmd/freelance validate path/to/graphs/
```

## Code Style

- TypeScript strict mode
- No implicit `any`
- Library code throws errors; CLI code catches and exits with appropriate codes
- All file operations are synchronous (intentional for CLI context)

## Tests

Tests run under [Vitest](https://vitest.dev). Each source module has a corresponding test file. Integration tests cover cross-module behavior.
```bash
npm test                    # Run all tests
npm run test:coverage       # Run with the coverage threshold enforced
```

## Reporting Issues

Open an issue on GitHub. Include: what you did, what you expected, what happened, and your Node.js version.

## Future

- Move `@inquirer/prompts` to `optionalDependencies` — it's only used by `freelance init` and adds ~1.5MB for users who only need the engine.
