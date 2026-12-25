# audit-overrides

Fixes what `npm audit fix` leaves behind, and npm overrides that are not applied.

## Audit fix for nested packages

`npm audit fix` often says "No fix available" for a package deep in your tree. The usual way out is to write [`overrides`](https://docs.npmjs.com/cli/configuring-npm/package-json#overrides) by hand. This does it for you:

```sh
npx --allow-git=root github:peteti-avinash/audit-overrides
```

Run it in the folder with your `package-lock.json`. Add `--dry-run` to only see what would change. You need Node 18.3 and npm 8.3 or newer.

```console
$ npx --allow-git=root github:peteti-avinash/audit-overrides --breaking --test "npm run check"
Vulnerabilities: 39 at the start, 39 after "npm audit fix", 16 now

Fixed
  websocket-driver        0.7.5 -> 0.8.3         critical  breaking update
  nth-check               1.0.2 -> 2.0.1         high      breaking update
  ...

Not fixed
  webpack-dev-server  4.15.2  moderate  ^5.2.6: "npm run check" fails with it
  ...

Changed: package.json, package-lock.json
```

(A new create-react-app project, December 2026.)

It picks the smallest update without a known problem, writes the override and checks that npm really used it. If something goes wrong, your files are put back.

### Breaking updates

Some fixes only exist in a new major version. These are listed, but not installed until you ask:

```sh
npx --allow-git=root github:peteti-avinash/audit-overrides --breaking --test "npm test"
```

If your tests fail, it finds the update that broke them and drops only that one. Without `--test` it can't know what still works, and a test only finds what it covers.

## npm ignores my overrides

You add `overrides`, `npm install` says "up to date", and the old version is still there. This happens a lot in workspaces ([npm/cli#4834](https://github.com/npm/cli/issues/4834)). You don't have to delete `package-lock.json`. Run this:

```sh
npx --allow-git=root github:peteti-avinash/audit-overrides apply
```

```console
Applied
  fast-uri  3.1.9 -> 3.1.0

Changed: package-lock.json
```

Only the packages with an override are changed. If npm can't use a rule, it tells you which one and why. With `--dry-run` it exits with 1 when an override is not applied, so you can use it in CI.

`npm update <package>` is often enough too. `npm ls <package>` shows `invalid` where an override is not applied.

## Options

| Option | |
| --- | --- |
| `--dry-run` | only show what would change |
| `--breaking` | also try new major versions |
| `--test "<command>"` | drop the updates that make this command fail |
| `--omit-dev` | ignore `devDependencies` |
| `--package-lock-only` | do not touch `node_modules` |
| `--json` | print JSON |

`apply` knows `--dry-run`, `--package-lock-only` and `--json`. `--test` can't be used with `--dry-run` or `--package-lock-only`.

The exit code is 0 when nothing vulnerable is left, 1 when something is, and 2 on an error.

## Limits

- Packages inside another package, installed under another name, or from git, a file or a URL are only reported.
- `peerDependencies` are never changed.
- An override stays until you remove it.
- For pnpm use `pnpm audit --fix`, for Yarn 1 [yarn-audit-fix](https://github.com/lockgraph/yarn-audit-fix).

## License

MIT
