# Contributing to Agent Antibug

Thanks for wanting to help. This guide covers what you need to submit a change.

## Set up your environment

```bash
corepack enable
pnpm install
```

You need Node.js 20.19 or later and pnpm 10.

## Workflow

1. Open an issue, or comment on an existing one, before starting a large change.
2. Create a branch from `main` with a descriptive name (`fix/health-redis`, `feat/slack-adapter`).
3. Keep changes small and focused. One pull request, one purpose.
4. Before opening the PR, run:

   ```bash
   pnpm lint
   pnpm typecheck
   pnpm test
   pnpm test:int   # needs Docker; for changes to the API, the worker or storage
   ```

5. In the PR, describe what changes, why, and how you tested it. Link the issue it resolves.

## Code rules

- Strict TypeScript. Do not use `any` unless a comment documents the reason.
- Data that crosses a boundary (webhooks, HTTP, files, model output) is validated with Zod.
- `packages/core` does no I/O and depends on no other packages.
- Every behavior change comes with Vitest tests, next to the code (`*.test.ts`). Use property-based tests when the logic is pure (urgency, routing, profile).
- Do not commit secrets. Environment variables are documented in `deploy/.env.example`.
- Keep package names under `@antibug/*` and relative imports without extensions.
- Write code, comments, docs and commit messages in English. The dataset is intentionally multilingual.

Some comments and documents cite `design.md §n`, `Rn.m` or `Task n`. These refer to the project's internal specification, which is not published in this repository.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/): `feat:`, `fix:`, `docs:`, `test:`, `chore:`.

## Security

If you find a vulnerability, do not open a public issue. Contact the maintainers through a private channel and wait for a reply before disclosing it.

## License

By contributing, you agree that your contribution is distributed under the project's [Apache-2.0](LICENSE) license.
