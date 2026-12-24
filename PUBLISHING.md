# Publishing Graphweft to the VS Code Marketplace

This guide takes you from a clean checkout to a published extension. It also
covers the two Graphweft-specific gotchas (a flat `node_modules` and the runtime
assets inside it) that will otherwise produce a broken `.vsix`.

> **TL;DR**
> ```bash
> pnpm install                               # flat node_modules, see step 4
> npm test                                   # clean build + every suite
> npm run package:vsix                       # → graphweft-0.9.0.vsix
> # install the .vsix locally and smoke-test it (step 6), THEN:
> node_modules/.bin/vsce login ThisaraPramu  # paste the PAT from step 2
> node_modules/.bin/vsce publish --packagePath graphweft-0.9.0.vsix
> ```

---

## 1. Prerequisites

| Requirement | Why |
| --- | --- |
| **Node 20+** | vsce 3 needs it. (The npm package itself runs on Node 18+.) |
| **`@vscode/vsce`** | The official packaging/publishing CLI. Already a dev dependency: run it as `node_modules/.bin/vsce`. |
| **An Azure DevOps account** | The Marketplace authenticates publishers through Azure DevOps (it's free). |
| **A Marketplace publisher** | The identity your extension ships under. |

---

## 2. Create your publisher (one-time)

> The publisher **`ThisaraPramu`** already exists (it owns the old `codemap-graph`
> listing), so only the token below is needed for a release.

1. Sign in at **https://dev.azure.com** with the Microsoft account you want to own the extension.
2. Go to **https://marketplace.visualstudio.com/manage** and click **Create publisher**.
3. Pick a **publisher ID** (lowercase, no spaces — e.g. `acme-tools`). This is permanent and public.
4. Fill in the display name and you're done.

### Create a Personal Access Token (PAT)

vsce authenticates with a PAT, not your password.

1. In Azure DevOps → click your avatar → **Personal access tokens** → **New Token**.
2. **Organization:** select **All accessible organizations** (important — a token scoped to one org will fail).
3. **Scopes:** click **Show all scopes** → **Marketplace** → check **Manage**.
4. Set an expiry, create it, and **copy the token now** (it's shown once).

Store it somewhere safe (a password manager). You'll paste it into `vsce login`.

---

## 3. Check the identity fields in package.json

These are set for the real listing. Check them before a release; only `version` should change:

```jsonc
// package.json
"name": "graphweft",
"version": "0.9.0",
"publisher": "ThisaraPramu",
"repository": { "type": "git", "url": "git+https://github.com/ThisaST/graphweft.git" },
"bugs": { "url": "https://github.com/ThisaST/graphweft/issues" },
"homepage": "https://github.com/ThisaST/graphweft#readme"
```

`publisher` must match the publisher ID the token belongs to, or the Marketplace rejects the
publish. `publisher` + `name` form the permanent listing ID, `ThisaraPramu.graphweft`.

Also already set:

- `displayName`, `description`, `categories`, `keywords`, `galleryBanner`
- `icon: "media/icon.png"` → the logo shown in the Marketplace and the chat participant
- `license: "MIT"` (with a `LICENSE` file at the repo root)
- `engines.vscode: "^1.95.0"`

`description` and `keywords` also feed the npm page. Read `CLAUDE.md` before rewording them.

---

## 4. `node_modules` must be flat

`vsce` walks `node_modules` the way npm does and does not reliably follow pnpm's default
symlinks. A VSIX packaged from a symlinked tree can ship **without Cytoscape or the sql.js
WASM**, which breaks the graph view and the index at runtime.

The committed `.npmrc` sets `node-linker=hoisted`, so `pnpm install` already produces a flat
tree. To check:

```bash
find node_modules -maxdepth 2 -type l -not -path '*/.bin/*'   # must print nothing
```

If it prints packages, delete `node_modules` and run `pnpm install` again.

---

## 5. What ships in the VSIX (and what must NOT be stripped)

`vsce` includes everything **except** what `.vscodeignore` lists, and it
automatically prunes `devDependencies` while keeping production `dependencies`.

Graphweft loads two things from `node_modules` **at runtime**, so they must end
up in the package:

| Asset | Loaded by | Loaded how |
| --- | --- | --- |
| `node_modules/cytoscape/dist/cytoscape.min.js` | `src/viz/graphWebview.ts` | webview `<script>` via `asWebviewUri` |
| `node_modules/sql.js/dist/sql-wasm.wasm` | `src/graph/sqliteGraphStore.ts` | `require.resolve('sql.js/dist/..')` |

The committed `.vscodeignore` keeps these explicitly. **Verify** they're in the
package before you publish:

```bash
node_modules/.bin/vsce ls | grep -E "cytoscape.min.js|sql-wasm.wasm|media/icon.png|out/extension.js"
```

All four must be listed. If any are missing, re-check step 4 and `.vscodeignore`.

### What must NOT ship: the local embedding runtime

`@huggingface/transformers` (and its `onnxruntime-node`/`sharp` native
binaries — hundreds of MB) is a production dependency **for the headless
CLI/MCP distribution only**. The extension's semantic path talks to Ollama over
HTTP and never imports it, and `.vscodeignore` excludes it, the packages only it
pulls in, and the compiled tests and benchmarks. (`out/mcp` and `out/node` do ship: the README
documents running the MCP server from the extension folder.) Confirm none of it leaked in:

```bash
node_modules/.bin/vsce ls | grep -E "@huggingface|onnxruntime|node_modules/sharp|@img/|out/(test|benchmark)/" && echo "LEAK — fix .vscodeignore" || echo "clean"
```

Never add a broad `!out/**` line to `.vscodeignore`: vsce applies every `!` rule last, so it
re-includes the tests and benchmarks however they are ignored above it.

---

## 6. Build, package, and smoke-test locally

```bash
npm test                         # clean compile, then all 18 suites should print "passed"
npm run package:vsix             # → graphweft-0.9.0.vsix
```

Do not call `vsce package` directly: it stops with *"Both a .vscodeignore file and a "files"
property in package.json were found"*. npm needs `files` and the VSIX needs `.vscodeignore`, so
the script hides `files` from vsce for the length of the build.

Install the VSIX into a clean VS Code and exercise the real features — this
catches packaging bugs the unit tests can't:

```bash
code --install-extension graphweft-0.9.0.vsix
```

Then in that window confirm:

1. **`@graphweft /help`** lists the slash commands (participant + icon loaded).
2. **`@graphweft /viz`** opens the graph — proves Cytoscape shipped.
3. **`Graphweft: Build Local Index`** completes — proves the sql.js WASM shipped.
4. The **Graphweft sidebar** and **Privacy Center** open without errors.

Uninstall the test copy when done:
`code --uninstall-extension ThisaraPramu.graphweft`.

If `code` is not on your PATH, run **Shell Command: Install 'code' command in PATH** from the
VS Code command palette.

---

## 7. Publish

```bash
node_modules/.bin/vsce login ThisaraPramu     # paste the PAT from step 2
node_modules/.bin/vsce publish --packagePath graphweft-0.9.0.vsix
```

`--packagePath` uploads the exact file you smoke-tested. Plain `vsce publish` tries to rebuild
and fails with the error described in step 6.

The extension appears at
`https://marketplace.visualstudio.com/items?itemName=ThisaraPramu.graphweft`
within a minute or two. Users install with:

```bash
code --install-extension ThisaraPramu.graphweft
```

### Point the old listing at the new one

Up to 0.4.4 the extension was published as `ThisaraPramu.codemap-graph`. That is a separate
listing, so publishing Graphweft does not update or redirect it. Once Graphweft is live:

1. Open **https://marketplace.visualstudio.com/manage/publishers/ThisaraPramu**.
2. On **Codemap — Local Code Graph**, choose **Deprecate**.
3. Set the replacement extension to `ThisaraPramu.graphweft`, with a message such as
   *"Codemap is now Graphweft. New versions are published there."*

The old page then shows the notice, and VS Code offers its users a **Migrate** button. No new
version of the old extension is needed. Do not remove the old listing: that breaks its links.

---

## 8. Updating later

1. Make changes, move the changelog's **Unreleased** entries under a new version, and edit `version`.
2. Repeat steps 5 to 7 with the new file name. npm is a separate release: see `CLAUDE.md`.
3. The Marketplace shows the new version; installed clients auto-update.

---

## 9. Alternatives & extras

- **Open VSX** (for VSCodium / Cursor / Gitpod / Theia users): publish the same
  VSIX with [`ovsx`](https://github.com/eclipse/openvsx): `npx ovsx publish *.vsix -p <openvsx-token>`.
- **Private distribution (no Marketplace):** just hand teammates the `.vsix`
  and have them run `code --install-extension <file>.vsix`. Given Graphweft's
  local-first/privacy framing, this is a perfectly good way to roll it out
  internally without ever listing it publicly.
- **CI publishing:** store the PAT as a secret and run `vsce publish -p $VSCE_PAT`
  in your pipeline.

---

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `Missing publisher name` | `publisher` was removed from `package.json`. It must be `ThisaraPramu`. |
| Graph view blank / "cytoscape is not defined" | Cytoscape didn't ship — repackage from a flat `node_modules` (step 4) and re-check `vsce ls`. |
| Index build throws on WASM load | `sql.js/dist/*.wasm` didn't ship — same fix as above. |
| `401 Unauthorized` on publish | PAT expired or not scoped to **Marketplace → Manage / All accessible organizations**. |
| VSIX is huge | The embedding runtime or build output leaked in. Run the leak check in step 5. |
