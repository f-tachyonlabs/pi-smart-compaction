# TODOS

## Publish to npm and list in the pi package gallery

- **What:** Publish the package to npm as `pi-smart-compaction`, so that `pi install npm:pi-smart-compaction` works, and the [pi package gallery](https://pi.dev/packages) lists it.
- **Why:** The gallery lists npm packages only. Users find packages there. A git install does not show in the gallery.
- **Pros:** Users can find the package. `pi update` can update an npm install that has no fixed version.
- **Cons:** An npm account and a release step for each version. Two install sources to keep the same.
- **Context:** v0.1.0 uses the git install only. `package.json` already has the `pi-package` keyword. pi installs git packages with `--omit=dev --omit=peer`; check that npm installs behave the same.
- **Depends on:** a stable v0.x release and a check that the npm name is still free.

## Keep the action pins current

- **What:** Update the commit hashes of the GitHub Actions in `.github/workflows/` when a new version of an action has a fix. A Dependabot configuration for `github-actions` can open these pull requests.
- **Why:** 0.1.2 pins each action to a full commit hash. A pin does not get the fixes of new versions.
- **Context:** The comment after each hash gives the version. `tests/workflows.test.ts` checks the format.

## A TypeScript type check in CI

- **What:** Add a CI step that runs a type check of `lib/`, `extensions/`, and `tests/` (for example `bunx tsc --noEmit` with a `tsconfig.json`).
- **Why:** bun runs TypeScript without a type check. A wrong type in a rarely used path shows only at run time.
- **Cons:** pi's types change between versions; the check can fail on a new pi without a real defect.
- **Context:** 0.1.3 pins `@types/bun` to an exact version, which a type check needs.

## Idle prunes in the first window after the pi warming fix

- **What:** Let the idle rule prune also in a window without a summary or a custom message.
- **Why:** pi's idle cache warming stops after a `context_edit` (pi issue #10956). Thus v0.2.0 prunes idle gaps only where the warming already stopped.
- **Pros:** More saving in the first window of each session.
- **Cons:** None after the fix. Before the fix, more cold writes.
- **Context:** The design rule "6.2 item 2". pi `sdk.js` `cacheContextIsCurrent` compares message objects by identity.
- **Depends on:** A pi release whose fix also covers edited `toolResult` entries.
