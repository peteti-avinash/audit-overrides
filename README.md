# audit-overrides

**`npm audit fix` for the packages it leaves behind.**

`npm audit fix` can only update a nested package when the package above it allows the new version. For the rest it prints "No fix available", or suggests `npm audit fix --force`, which in a create-react-app project means installing `react-scripts@0.0.0`.

The usual way out is to write [`overrides`](https://docs.npmjs.com/cli/configuring-npm/package-json#overrides) into `package.json` by hand. This program does that for you, checks that npm really used them, and can run your tests to drop the ones that break something.

```sh
npx --allow-git=root github:peteti-avinash/audit-overrides
```

Run it in the folder that has your `package-lock.json`. Add `--dry-run` to only see what would change. (npm 12 does not run programs from GitHub without `--allow-git=root`; older versions ignore the option.) It needs Node 18.3 and npm 8.3 or newer, and is tested with npm 8, 9, 10, 11 and 12.

## What it does

A new create-react-app project, with a check script that runs the tests, the production build and the development server:

```console
$ npx --allow-git=root github:peteti-avinash/audit-overrides --breaking --test "npm run check"
Vulnerabilities: 39 at the start, 39 after "npm audit fix", 16 now

Fixed
  websocket-driver        0.7.5 -> 0.8.3         critical  breaking update
  nth-check               1.0.2 -> 2.0.1         high      breaking update
  postcss                 7.0.39 -> 8.5.23       high      breaking update
  serialize-javascript    4.0.0, 6.0.2 -> 7.1.3  high      breaking update
  svgo                    1.3.2 -> 2.8.4         high      breaking update
  underscore              1.13.6 -> 1.13.8       high
  webpack-dev-middleware  5.3.4 -> 7.4.6         high      breaking update
  uuid                    8.3.2 -> 11.1.1        moderate  breaking update
  @tootallnate/once       1.1.2 -> 2.0.1         low       breaking update

Not fixed
  domutils            2.8.0   high      ^4.1.0: css-select loads "domutils" with require(), but domutils 4.1.0 is an ES module
  css-what            6.2.2   moderate  ^8.1.0: css-select loads "css-what" with require(), but css-what 8.1.0 is an ES module
  webpack-dev-server  4.15.2  moderate  ^5.2.6: "npm run check" fails with it

Changed: package.json, package-lock.json
```

(December 2026. New advisories come out all the time, so your numbers will differ.)

1. It runs `npm audit fix` first, because a normal update is better than an override.
2. For each vulnerable package that is left, it picks the smallest update without a known vulnerability. By default it stays within the same major version (or the same minor version for 0.x).
3. It writes the overrides. Other copies of the package with a different major version are left alone. A vulnerable direct dependency gets its version in `package.json` changed instead, because npm does not allow an override for it.
4. It checks the new lockfile: the old version must be gone and nothing else may be downgraded. Then it audits again, since a new version can bring its own vulnerable packages.

If anything goes wrong, `package.json` and `package-lock.json` are put back as they were.

## Breaking updates

Many fixes exist only in a new major version. Those can break the package that uses them, so they are only listed until you ask for them:

```sh
npx --allow-git=root github:peteti-avinash/audit-overrides --breaking --test "npm test"
```

- Updates that cannot work are skipped right away: the package above loads a file that is gone, or uses `require()` on something that is now an ES module.
- The command after `--test` runs once before any change, then with the updates. When it fails, the program narrows down which update is to blame and drops only that one.

Without `--test` the program cannot know what still works. And a test only finds what it covers: in the project above, `webpack-dev-server` 5 passes the tests and the build but breaks `npm start`, so the check starts the development server too.

## Options

| Option | |
| --- | --- |
| `--dry-run` | show what would change, then put everything back |
| `--breaking` | also try updates to a new major version |
| `--test "<command>"` | run this command and drop the updates that make it fail. It installs packages, so it cannot be combined with `--dry-run` or `--package-lock-only` |
| `--omit-dev` | ignore `devDependencies` |
| `--package-lock-only` | do not touch `node_modules` |
| `--json` | print the result as JSON |

The exit code is 0 when nothing vulnerable is left, 1 when something is, and 2 on an error.

## npm ignores my overrides

If you write overrides by hand, these are the traps this program works around. All were checked with npm 8 to 12.

- **`"qs@<6.16.0": "^6.16.0"` does nothing, or `npm ci` says the lockfile is out of sync.** npm 8, 9 and 10 can forget a rule when its key does not include the new version. Use `"qs"`, `"qs@6"`, or put it below the package that needs it: `"request": { "qs": "^6.16.0" }`. npm 11 fixed this.
- **A new override has no effect in a workspace project** ([npm/cli#4834](https://github.com/npm/cli/issues/4834)). npm does not apply it to packages that are already in the lockfile. You do not have to delete the whole lockfile: remove the entries of the package and of the packages that depend on it from `package-lock.json`, then run `npm install`.
- **The lockfile is right but `node_modules` still has the old version** ([npm/cli#10461](https://github.com/npm/cli/issues/10461)). After `npm install --package-lock-only`, npm believes the new version is installed. Delete `node_modules/.package-lock.json` and run `npm install`.

## Limits

- Packages shipped inside another package (such as the ones inside `npm` itself) and packages installed under another name are reported, not changed. So are git, file and URL dependencies.
- Your `peerDependencies` are never changed, because that range is meant for the people who use your package.
- An override stays until you remove it. When the packages above have caught up, delete it and run `npm audit` again.
- For pnpm use `pnpm audit --fix`, for Yarn 1 [yarn-audit-fix](https://github.com/lockgraph/yarn-audit-fix).

## License

MIT
