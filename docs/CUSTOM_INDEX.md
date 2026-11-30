# An index of your own

You probably do not need one:

- **A module for everybody** belongs in the [main index](../plugin-index/README.md): a pull request, and everybody has it without any setup.
- **A private module** needs no index: put its folder into `data/modules/`, and in `deneb.toml` use `{ path = "..." }` ([MODULES.md](MODULES.md)).

An index of your own takes ongoing work on purpose. Modules run with all rights of the server, the main index is reviewed, and nobody reviews yours. So Deneb accepts another index only with a complete, fresh chain of signatures. There is no way to switch these checks off, and no way to add an index in the panel:

| File | Signed by | Valid for at most | What it fixes |
| --- | --- | --- | --- |
| `root.json` | at least 2 of at least 3 root keys | 180 days | which signer key counts |
| `snapshot.json` | the signer key | 14 days | the content of `index.json`, with a serial that never goes down |
| `index.json` | (through the snapshot) | | the hash of every file |

You need:

- three people or places that each keep one root key offline, and two of them together at least every 180 days,
- a signer key (never one of the root keys),
- somebody who signs the index again at least every 14 days, even when nothing changed. Once the signature expires, the index cannot be used for installing or updating. Installed modules keep running,
- HTTPS hosting that serves the files without redirects (for example raw.githubusercontent.com),
- access to the settings of every Deneb server and every game that uses the index.

## 1. The keys

Each root key holder makes a key on their own computer, offline if possible. The signer makes one too. The passphrase has at least 16 characters and comes from the environment, so it does not end up in the shell history:

```bash
read -rs DENEB_KEY_PASSPHRASE && export DENEB_KEY_PASSPHRASE
deneb index keygen --out root-anna.deneb-key
```

In PowerShell, set it with:

```powershell
$env:DENEB_KEY_PASSPHRASE = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString)).Password
```

Every key file stays with its holder, with an offline backup. Only the public keys (`ed25519:...`) are shared. Compare their fingerprints over a second channel, such as a call. If so many root keys are lost that too few are left to sign, or enough of them to sign are stolen, nothing can repair the index: everybody who uses it has to get new keys by hand.

## 2. The folder

Create a repository with the same layout as [plugin-index](../plugin-index/README.md) (`plugins/<id>/<version>/`). Add modules with `deneb publish --to <folder>`, and check every change with `deneb index check`. The rules of the main index apply here too: a published version never changes and never disappears. The IDs of built-in modules are not allowed, and a server takes no module with an ID that it already has from somewhere else.

## 3. The root file

The first holder writes it with the signer's public key. `--name` is the name everybody uses for this index (not `main`):

```bash
deneb index root <folder> --key root-anna.deneb-key --name studio --version 1 --days 170 --signer "ed25519:<the signer's public key>"
```

The other holders check the output of this command (name, version, date, signer) before they pass the file on:

```bash
deneb index cosign <folder> --key root-bartek.deneb-key
```

Repeat this step with a higher `--version` before the date passes and whenever the signer key changes. Never lower the version: everybody who has seen the higher one refuses the index.

## 4. The snapshot

After every change of `index.json`, and at least every 14 days:

```bash
deneb index sign <folder> --key signer.deneb-key --name studio --serial 1 --days 14
```

`--serial` goes up by at least 1 every time. Publish `root.json`, `snapshot.json`, `index.json` and `plugins/` together. While they do not match, nobody can load the index. Never use an older serial: everybody who has seen the newer one refuses it. After a mistake, publish a correction with a higher serial.

Do not keep the signer key as an automatic job's secret in the same repository as the index. Otherwise whoever takes over the repository can sign modules too, and the signer key protects nothing.

## 5. Every server

On each server, as `data/indexes.json` (with `deploy/install.sh`: `/var/lib/deneb/indexes.json`), readable by the `deneb` user:

```json
{
  "studio": {
    "url": "https://raw.githubusercontent.com/<owner>/<repository>/main/",
    "rootKeys": ["ed25519:<Anna>", "ed25519:<Bartek>", "ed25519:<Celina>"],
    "threshold": 2,
    "tokenEnv": "DENEB_INDEX_STUDIO_TOKEN"
  }
}
```

- `rootKeys` holds all root public keys (at least 3), `threshold` how many must sign (at least 2).
- `tokenEnv` is only for private repositories: the name of an environment variable with an access token that may only read this repository. Deneb sends the token only to this index's address.

Restart Deneb. A mistake in this file stops it from starting and names the problem. The modules then appear on the Modules page with the index's name. Deneb remembers the highest version and serial it has accepted. A module only updates from the index it came from.

Changing a root key means changing this file on every server and the section below in every game, before the new keys sign `root.json`.

## 6. Every game

In `deneb.toml`:

```toml
[modules]
world = { index = "studio", version = "1.0.0" }

[indexes.studio]
url = "https://raw.githubusercontent.com/<owner>/<repository>/main/"
rootKeys = ["ed25519:<Anna>", "ed25519:<Bartek>", "ed25519:<Celina>"]
threshold = 2
tokenEnv = "DENEB_INDEX_STUDIO_TOKEN"
```

Everybody who runs `deneb install` needs the token in their environment if the repository is private. `deneb.lock` remembers the highest version and serial that were accepted, and the hash of every installed version: commit it. A dependency that should come from this index needs its own line in `[modules]`; otherwise `deneb install` looks for it in the main index.

## What the checks prevent

- **A taken-over repository** can stop the index, but it cannot change modules without the signer key.
- **A stolen signer key** can sign modules, but only until you publish a new `root.json` with another signer and everybody has loaded it. Until then, take the index offline: nobody can install or update from it while it cannot be read. The files it has already installed stay, so check them on every server.
- **An older index** is refused by everybody who has seen a newer one. Without a fresh signature, nobody can install from any index older than 14 days.
- **One stolen root key** cannot sign a root file by itself.
