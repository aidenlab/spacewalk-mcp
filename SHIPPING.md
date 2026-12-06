# Shipping

spacewalk-mcp does not pick up Spacewalk changes by itself. Production runs the Spacewalk commit
named in `viewer.pin`, until `scripts/ship.sh` moves it.

`scripts/ship.sh --dry-run` shows what would ship, and changes nothing.

## I changed Spacewalk

1. **spacewalk:** merge to `main` and push.
2. **spacewalk-mcp:** `scripts/ship.sh`

## I changed spacewalk-mcp

1. **spacewalk-mcp:** merge to `main`, then `scripts/ship.sh`

## I gave the model something new to do in Spacewalk

This is the only case with an npm publish. The package `@aidenlab/spacewalk-remote` holds the
messages spacewalk-mcp and Spacewalk send each other. Its code is spacewalk-mcp's `remote/` folder,
but Spacewalk installs it from npm at an exact version. So a new message reaches Spacewalk only once
it is published and Spacewalk raises its version.

**spacewalk-mcp**

1. Add the tool, and its message in `remote/`.
2. Raise `PROTOCOL_VERSION` in `remote/src/protocol.ts` only if an older Viewer cannot work with the
   new server. A change that only adds messages leaves it alone.
3. Raise the package version: `npm version <x.y.z> --workspace remote --no-git-tag-version`
4. Merge to `main`.
5. Publish: `gh release create v<x.y.z> --target main --title "spacewalk-remote <x.y.z>"`.
   The tag must match the version in `remote/package.json`, or the publish fails.
6. Approve the publish run under the repo's **Actions** tab. Nothing reaches npm until you do.
7. Check it arrived (it can take a few minutes): `npm view @aidenlab/spacewalk-remote dist-tags`.
   A published version can never be replaced. A fix is the next version.

**spacewalk**

8. Set the exact new version in `package.json`: `"0.3.1"`, never `"^0.3.1"`. Then `npm install`,
   `npm test`, `npm run build`.
9. If you linked your local copy while developing (`npm install ../spacewalk-mcp/remote --no-save`),
   run `npm install` again to drop the link. A deploy refuses to build with it.
10. Make the Viewer act on the new message. Merge to `main` and push.

**spacewalk-mcp**

11. `scripts/ship.sh`. The Worker goes live before the Viewer page. If `PROTOCOL_VERSION` changed,
    open Viewers say "This viewer is out of date" until the page finishes uploading.

`ship.sh` refuses to ship when `remote/` changed but the new version is not published (steps 3–7) or
not set in Spacewalk (steps 8–10), and names the step that was missed.

## Two kinds of tag

This repo has two kinds of tag, and they mark different things.

- **`prod-YYYY-MM-DD`** (`.1`, `.2` for later releases that day) is a production release. `ship.sh`
  makes it. `scripts/deploy-prod.sh <tag>` deploys it.
- **`v<x.y.z>`**, such as `v0.3.1`, is a release of the npm package `@aidenlab/spacewalk-remote`,
  not of spacewalk-mcp. Step 5's `gh release create` makes it, and that release is what publishes
  the package. `ship.sh` checks for the tag to confirm a version was published from here.

So a `v` tag on `main` does not mean `main` is live; only a `prod-` tag does. One commit can carry
both. `remote-0.1.0` and `remote-0.2.0` are the package's tarball releases from before npm.

## Undo

`scripts/deploy-prod.sh <the previous prod- tag>`
