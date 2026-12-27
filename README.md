# Photo Editor

Web-based photo editor: React 19, TypeScript 6, Vite 8, Tailwind CSS v4.

## Features

- Layer-based editing with history
- Tools: draw, transform, text, selection, color adjustments
- PSD import/export
- Vector & raster layers
- Affine transforms with retained history
- Durable history replay

## Tech Stack

| Category  | Stack                         |
| --------- | ----------------------------- |
| Framework | React 19 + React Compiler     |
| Language  | TypeScript 6 (strict)         |
| Build     | Vite 8                        |
| Testing   | Vitest 5 (jsdom) + Playwright |
| Styling   | Tailwind CSS v4 + PostCSS     |
| Linting   | ESLint 10 (flat) + Prettier   |
| CI/CD     | GitHub Actions                |

## Getting Started

**Prerequisites:** Node.js 24+ (`.nvmrc`), npm 10+

```bash
npm install
npm run dev      # development
npm run build    # production build
npm run preview  # preview build
```

WSL2: see [`docs/WSL-SETUP.md`](docs/WSL-SETUP.md).

## Analytics (GTM)

Vite injects Google Tag Manager only during `vite build`; development servers,
Vitest, and the Playwright wrapper's dev server do not include it. The runtime
loader skips WebDriver and localhost hosts. Production uses the existing
`GTM-WBWSB9XS` container by default, so no environment change is required. Set
`VITE_GTM_ID` to a valid container ID to override it for a build, or set it to an
empty string to disable GTM for that build.

## Testing

```bash
npm run test           # unit (jsdom)
npm run test:integration  # integration (PSD/file)
npm run test:e2e       # e2e (Playwright, headless by default)
npm run test:e2e:unit  # e2e helper unit tests
```

Headless is default and enforced. Headed runs (`npm run test:e2e:headed`) are opt-in; your interactions become real input causing flaky-looking failures. Enforced by `e2e/global-setup.ts` and `kilo.jsonc`; `AGENTS.md` states the rule.

See [`e2e/README.md`](e2e/README.md), [`e2e/OPEN_PROBLEMS.md`](e2e/OPEN_PROBLEMS.md), [`e2e/MIGRATION-TODO.md`](e2e/MIGRATION-TODO.md).

## Linting & Type Checking

```bash
npm run lint:check   # lint + format check
npm run lint:fix     # auto-fix
npm run format       # format
npm run tsc          # type check
```

## CI/CD

GitHub Actions, read-only (`permissions: contents: read`, `persist-credentials: false`).

| Workflow job             | Purpose                                                                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `validate-dispatch`      | Validates repository-dispatch payloads and pins the source SHA used by the jobs.                                                                              |
| `ci-checks`              | ESLint, Prettier, `tsc -b` (including the E2E TypeScript project), tracked TypeScript project assertion, flood-fill performance guard, and production build.  |
| `unit-tests`             | App unit tests in four shards with v8 coverage written as blob reports (floors are enforced after the merge, not per shard).                                  |
| `unit-coverage`          | Merges the shard reports and enforces the app coverage floors on the whole suite; **blocking**.                                                               |
| `e2e-unit`               | E2E helper unit tests and coverage; **blocking** gate for `e2e/`; reuses `ci-checks` type-checking.                                                           |
| `windows-platform-tests` | Script tests and E2E helper tests on Windows; **blocking** platform coverage.                                                                                 |
| `audit`                  | `npm audit --audit-level=high`; separate `continue-on-error` job, so vulnerability findings are **non-blocking**. It does not check dependency license terms. |
| `e2e`                    | Headless Playwright on Linux and Windows (eight shards each; macOS paused); **blocking**; `fail-fast: false`.                                                 |
| `e2e-skip-baseline`      | Checks the complete sixteen-shard reports against `e2e/skip-baseline.json`; **blocking**.                                                                     |
| `ci`                     | Final required-status job; fails unless dispatch validation and all blocking checks, including Windows and the skip baseline, succeed.                        |

The `ci-checks` full-suite run includes integration tests; there is no separate Integration job.

Dependency licensing is not checked. `npm audit` checks vulnerability advisories only; the former allow/deny list is retired.

## Project Structure

```
src/
├── components/   # React components
├── contexts/     # React context providers (store, history, layers, tools)
├── hooks/        # Custom React hooks
├── tools/        # Tool implementations
├── util/         # Utility functions
├── __tests__/    # Test fixtures and setup
└── test/         # Test configuration
e2e/              # Playwright specs + helper unit tests
```

## Scripts

| Script                      | Description                                      |
| --------------------------- | ------------------------------------------------ |
| `dev`                       | Start dev server                                 |
| `build`                     | Production build                                 |
| `preview`                   | Preview production build                         |
| `test`                      | Unit tests                                       |
| `test:integration`          | Integration tests                                |
| `test:e2e`                  | Playwright specs (wrapper starts own dev server) |
| `test:e2e:raw`              | Bare `playwright test`                           |
| `test:e2e:unit`             | e2e helper unit tests                            |
| `test:e2e:unit:coverage`    | e2e helpers + coverage                           |
| `test:e2e:ui`               | Playwright UI (opens window)                     |
| `test:e2e:debug`            | Playwright inspector (opens window)              |
| `test:e2e:headed`           | Visible window (opt-in, don't touch)             |
| `test:e2e:install`          | Install Playwright Chrome                        |
| `test:e2e:update-baselines` | Rewrite visual-regression baselines              |
| `test:e2e:report`           | Open last HTML report                            |
| `test:e2e:clean`            | Remove run output                                |
| `tsc`                       | TypeScript check                                 |
| `lint`                      | ESLint                                           |
| `lint:check`                | Lint + format check                              |
| `lint:fix`                  | Auto-fix lint                                    |
| `format`                    | Prettier                                         |

## License

MIT
