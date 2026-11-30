# Deneb plugin index

The main index of modules for [Deneb](https://github.com/NcxyZero/Deneb). The panel's Modules page installs from it, and so does `deneb install` for the Luau halves.

```text
index.json                         made by `deneb index build`, never edited by hand
plugins/<id>/<version>/            the module's files, deneb.module.json among them
.github/workflows/check.yml        checks every pull request (once this folder is its own repository)
```

## Add a module or a new version

1. Make the module: `deneb module new <id>`, then follow its README. The [module guide](https://github.com/NcxyZero/Deneb/blob/main/docs/MODULES.md) explains everything.
2. Fork the index and clone your fork.
3. In the module's folder run `deneb publish --to <the index folder>`. It checks the module, copies it to `plugins/<id>/<version>/` and updates `index.json`.
4. Commit on a branch, push, and open a pull request that says what the module does and what data it keeps.

## Rules

- A published version never changes and never disappears: games and servers know its hashes. Publish a new version instead.
- The first module with an ID keeps it. New versions come from the same author, or with their agreement.
- A module runs on people's servers with all rights of Deneb. Readable source only: no minified or generated code, no downloading of code, no connections that its README does not name.
- `onPlayerDelete` deletes everything the module stores about a player, and `onGameDelete` everything about a game.
- At most 200 files, 1 MB each, 5 MB together. Bundle what the module needs (as readable source): `node_modules` is not copied.

Reviewers read all of a module's code before merging, and for an update all that changed since the last version.

## Moving this folder into its own repository

1. Copy the contents of this folder (with `.github` and `.gitattributes`) into the new public repository and push it.
2. In Deneb, change `MAIN_INDEX` in `src/registry/source.ts` to `https://raw.githubusercontent.com/<owner>/<repository>/main/`, and build and release Deneb.
3. Keep this folder until nobody uses an older Deneb: older versions still read it here.
4. Protect the `main` branch: only reviewed pull requests with a green check. Whoever can push there can run code on every server that installs a module.

Then remove the index steps from `.github/workflows/ci.yml`, the `index:build` and `index:check` scripts from `package.json`, and the tests that read `plugin-index`.
