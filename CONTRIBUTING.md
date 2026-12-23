# Contributing Guide

Thank you for contributing to Music Assistant Proxy! This guide will help you get started.

## Development Setup

1. Fork and clone the repository
2. First-time setup: `mise setup` (installs Node.js via mise, dependencies via pnpm, and creates `.env` from the example)
3. Edit `.env` if you need non-default configuration
4. Start the stores: `docker compose up -d redis state postgres`
5. Apply the database migrations: `mise migrate`
6. Start the development server: `mise dev`

After pulling new changes later, run `mise update` to refresh dependencies.

## Commit Convention

This project follows the [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) specification.

### Commit Message Format

```
<type>(<scope>): <subject>

[optional body]

[optional footer]
```

### Types

| Type       | Description              | Version Bump  |
| ---------- | ------------------------ | ------------- |
| `feat`     | New feature              | Minor (0.x.0) |
| `fix`      | Bug fix                  | Patch (0.0.x) |
| `docs`     | Documentation changes    | None          |
| `style`    | Code style changes       | None          |
| `refactor` | Code refactoring         | None          |
| `perf`     | Performance improvements | Patch (0.0.x) |
| `test`     | Test changes             | None          |
| `build`    | Build system changes     | None          |
| `ci`       | CI/CD changes            | None          |
| `chore`    | Maintenance tasks        | None          |
| `revert`   | Revert previous commit   | None          |

### Scope (Optional)

The scope should be the name of the module affected:

- `proxy`
- `cache`
- `redis`
- `config`
- `providers`
- `metrics`
- `health`

### Examples

```bash
# Feature
feat(proxy): add path-prefix allowlist routing

# Bug fix
fix(cache): correct TTL floor when upstream omits Cache-Control

# Provider work
feat(providers): inject shared fanarttv api_key server-side

# Documentation
docs: update provider allowlist table

# Breaking change
feat(cache)!: change Redis value schema to Hash per entry

BREAKING CHANGE: Cached entries are now stored as one Redis Hash per entry
(status, ct, headers, body) instead of a single serialized string.
```

## Making Commits

```bash
git add .
git commit -m "feat(cache): add single-flight request coalescing"
```

**Note:** All commits are validated by commitlint (via the Husky `commit-msg` hook).
Invalid commit messages will be rejected, so follow the Conventional Commits format above.

### Commit Signing

All commits must be signed. Configure commit signing (GPG, SSH, or S/MIME) and sign with `git commit -S`, or enable `commit.gpgsign true` globally so signing happens automatically. Unsigned commits will fail branch protection checks.

## Creating Pull Requests

1. Create a feature branch: `git checkout -b feat/my-feature`
2. Make your changes and commit using conventional commits
3. Push to your fork: `git push origin feat/my-feature`
4. Create a Pull Request with a clear description

### PR Title Format

PR titles **must** follow Conventional Commits, since the squash-merge commit (and therefore the release notes) is derived from the PR title:

```
feat(proxy): add HEAD-shares-GET cache key handling
fix(redis): honor MAX_CACHEABLE_BYTES cap on store
```

## Release Process

This project uses [Release Please](https://github.com/googleapis/release-please) for automated releases.

### How Releases Work

1. **Commit with conventional commits** to the `main` branch
2. **Release Please bot** automatically:
   - Monitors commits since the last release
   - Creates/updates a Release PR when new commits are pushed
   - Determines the version bump based on commit types
3. **Review the Release PR** - it will show:
   - The new version number
   - Updated CHANGELOG.md
   - Updated package.json version
4. **Merge the Release PR** when ready
5. **Automated actions** after merge:
   - Creates a GitHub Release
   - Creates a git tag (e.g., `v1.0.1`). The package name is left out of
     the tag (`include-component-in-tag: false`); 1.0.0, the only release
     before that setting, is tagged `music-assistant-proxy-v1.0.0`
   - Publishes release notes
   - Builds and pushes the container image to GHCR, tagged like the git tag
     (`ghcr.io/music-assistant/music-assistant-proxy:v1.0.1`)
   - Rolls that image out to the Nomad job, running the migrations first

### Version Bumping Rules

Release Please automatically determines the version bump:

| Commit Type        | Version Bump  | Example       |
| ------------------ | ------------- | ------------- |
| `feat:`            | Minor (0.x.0) | 0.1.0 → 0.2.0 |
| `fix:`             | Patch (0.0.x) | 0.1.0 → 0.1.1 |
| `BREAKING CHANGE:` | Major (x.0.0) | 0.1.0 → 1.0.0 |
| Other types        | None          | No release    |

### Manual Release Trigger

If the automated workflow doesn't trigger, you can manually run it:

1. Go to your GitHub repository
2. Click the **Actions** tab
3. Select the **Release Please** workflow
4. Click **Run workflow**
5. Select the branch (usually `main`)
6. Click **Run workflow**

## Module System

This package is native ESM (`"type": "module"`, TypeScript `module: nodenext`).
Two consequences worth knowing:

- **Relative imports need the `.js` extension**, even from a `.ts` file:
  `import { ProxyService } from './proxy.service.js'`. ESLint enforces this via
  `file-extension-in-import-ts`.
- **A type used in a decorated signature must be imported with `import type`**
  (or a namespace import). `isolatedModules` is on, so the compiler cannot tell
  on its own whether such an import is erasable.

Sentry's OpenTelemetry instrumentation cannot patch modules that are already
linked, so `src/instrument.ts` is preloaded with `node --import
./dist/instrument.js` rather than imported from `main.ts`. Any new entry point
needs the same flag.

## Code Quality

Before submitting a PR:

```bash
# Lint, format and type checks
mise check

# Auto-fix lint issues / apply formatting
mise lint:fix
mise format

# Run tests
mise test

# Or run the full CI suite exactly as GitHub Actions does
mise ci
```

## Questions?

If you have questions or need help, feel free to:

- Open an issue
- Start a discussion
- Reach out to the maintainers

Thank you for contributing!
