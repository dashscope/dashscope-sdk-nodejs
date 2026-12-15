# Releasing `dashscope-sdk-official`

Keep **npm package version**, **Git tag**, and **GitHub Release** on the same semver (e.g. `1.26.0` / `v1.26.0`).

## Before you publish

1. On `main`, set the version in `package.json` (and lockfile if you bump deps).
2. Update `CHANGELOG.md`: move items from `[Unreleased]` into a dated section `[x.y.z]` with compare links.
3. Run locally: `npm run lint`, `npm run typecheck`, `npm run build`, `npm test` (mocked HTTP via nock; no API key required). Optional smoke: `npm run test:live` with `DASHSCOPE_API_KEY` set (billable).

## Publish to npm (Trusted Publishing, stage-only)

Pushing tag `v*` triggers [`.github/workflows/release.yml`](../.github/workflows/release.yml). The `npm-stage` job verifies the tag matches `package.json` version, runs the mocked test suite, builds, and **stages** the publish via [Trusted Publishing](https://docs.npmjs.com/trusted-publishers) (GitHub Actions OIDC, no access token). The trusted publisher is stage-only, so the version is not public yet:

1. A maintainer approves the staged version with 2FA via the npm CLI (npm >= 12): `npm stage list dashscope-sdk-official --registry https://registry.npmjs.org/` to get the stage-id, then `npm stage approve <stage-id> --registry https://registry.npmjs.org/` (interactive 2FA; Security Key follows the printed browser auth link, keep the process running). The npmjs.com package page → staged publishes → approve is equivalent. Approval makes the version public and sets `latest`.
2. The `github-release` job creates the **GitHub Release** once staging succeeds (it may appear before you approve; approval is a human step and cannot run in CI).

One-time setup on npmjs.com (requires interactive 2FA in the browser): package **Settings → Trusted Publisher → GitHub Actions**, fill in:

- Organization/user: `dashscope`
- Repository: `dashscope-sdk-nodejs`
- Workflow filename: `release.yml`
- Allowed actions: leave **Allow npm publish** and **Allow npm dist-tag** unchecked (stage-only)

Also set package **Settings → Publishing access** to "Require two-factor authentication and disallow bypass 2fa tokens". OIDC trusted publishers are unaffected; the manual fallback below (regular token + interactive 2FA) still works.

Notes: a trusted publisher connection cannot be edited after creation (delete and recreate to change it), and a new connection expires unless its first successful publish happens within 2 days — release promptly after configuring.

Manual fallback (emergencies only): `npm publish --access public --registry https://registry.npmjs.org/` with a publish-rights account; new granular tokens have no 2FA bypass, so be ready to approve via the browser auth link (Security Key) or `--otp`.

## Git tag and GitHub Release

1. After local checks pass and the working tree is what you intend to ship:

   ```bash
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```

2. Watch the **Release** workflow run: `npm-stage` must succeed before `github-release` creates the Release. Then approve the staged version (see above). Edit the release description to paste the matching **CHANGELOG** section if you want richer notes.

## Checklist

- [ ] `CHANGELOG.md` updated for `X.Y.Z`
- [ ] `npm run lint` / `npm run typecheck` / `npm run build` / `npm test` OK locally
- [ ] Tag `vX.Y.Z` pushed; Release workflow green (`npm-stage` → `github-release`)
- [ ] Staged version approved with 2FA; new version visible on npmjs.com (may take a few minutes to propagate)
- [ ] Release appears under GitHub **Releases**
