# TODOS

## Publish to npm and list in the pi package gallery

- **What:** Publish the package to npm as `pi-smart-compaction`, so that `pi install npm:pi-smart-compaction` works, and the [pi package gallery](https://pi.dev/packages) lists it.
- **Why:** The gallery lists npm packages only. Users find packages there. A git install does not show in the gallery.
- **Pros:** Users can find the package. `pi update` can update an npm install that has no fixed version.
- **Cons:** An npm account and a release step for each version. Two install sources to keep the same.
- **Context:** v0.1.0 uses the git install only. `package.json` already has the `pi-package` keyword. pi installs git packages with `--omit=dev --omit=peer`; check that npm installs behave the same.
- **Depends on:** a stable v0.x release and a check that the npm name is still free.
