# Homebridge's checks

How the code here does on each of
[Homebridge's published checks](https://github.com/homebridge/plugins/blob/latest/CHECKS.md),
as of 30 December 2026. These are our own results. Homebridge decides.

Its last look, at version 1.1.0, left three open: `node-versions`,
`transport-keywords` and the code review. The first two are fixed here and
reach most people with the next stable release.

"Boot test" is `npm run test:boot`. It packs the plugin, installs it next to
real Homebridge 1 and 2, and starts it. CI runs it on every change.

| Check | Result | Evidence |
| --- | --- | --- |
| `installs` | Pass | Boot test installs the package with npm |
| `keyword` | Pass | `package.json` |
| `no-install-scripts` | Pass | `package.json` has none |
| `no-bundled-homebridge` | Pass | Only in `devDependencies` |
| `npm-dependencies` | Pass | `axios` and `fast-xml-parser`, both from npm |
| `not-a-beta` | Pass | `latest` is 1.1.1. The publish workflow sends betas to `beta` |
| `homebridge-version` | Pass | `engines` covers 2.6.0. Boot test runs on it |
| `node-versions` | Pass here, fixed in 1.1.1 | `engines` has 22, 24 and 26. CI runs all three |
| `loads` | Pass | Boot test |
| `platform-plugin` | Pass | `src/index.ts` registers a platform |
| `starts-without-settings` | Pass | Boot test, with no entry and with an empty one |
| `starts-with-settings` | Pass | Boot test, with a simulated controller |
| `frees-port` | Pass | The plugin listens on no fixed port. With a controller address, it opens a UDP socket for each exchange and closes it. Boot test restarts on the same one |
| `clean-shutdown` | Pass | Boot test: nothing sent or logged after the stop, even with an answer or a retry pending |
| `survives-network-failure` | Pass | Boot test, with no network |
| `survives-wrong-settings` | Pass here | Boot test, with nine settings of the wrong kind. Up to 1.2.0-beta.2, a number instead of a list in *Hide Equipment IDs* stopped Homebridge |
| `schema-exists` | Pass | `config.schema.json` |
| `schema-valid` | Pass | `ajv` accepts it as a JSON Schema. Not run through Homebridge's own check |
| `schema-required-list` | Pass | `required` is a list on the parent object |
| `plugin-alias` | Pass | `OmniLogicPool` |
| `alias-matches-code` | Pass | Same as `PLATFORM_NAME`. Boot test starts it by that name |
| `fork-alias` | Doesn't apply | Not a fork |
| `name-setting` | Pass | `config.schema.json` |
| `no-secrets-in-log` | Pass | Boot test looks for the email and password with debug on. `src/log-privacy.ts` hides the rest |
| `no-made-up-state` | Pass | Tiles show No Response when the data is old. No smoke, lock or door sensors |
| `no-secret-files` | Pass | Reads only its own two files |
| `no-env-files` | Pass | None in `src` |
| `no-dynamic-code` | Pass | None in `src` |
| `no-dynamic-require` | Pass | None in `src` |
| `no-unsafe-commands` | Pass | Runs no commands |
| `no-script-privileges` | Pass | No `sudo` |
| `writes-in-storage` | Pass | `src/token-store.ts` writes only in Homebridge's `persist` folder |
| `free-to-use` | Pass | No paid parts |
| `source-public` | Pass | Public on GitHub |
| `github-name` | Pass | Same name in `package.json` on GitHub and npm |
| `github-version` | Pass | GitHub has 1.2.0-beta.8, npm's `latest` is 1.1.1 |
| `github-releases` | Pass | Each version since 1.1.0 has one |
| `readable-code` | Pass | Plain compiled TypeScript, not minified |
| `licence` | Pass | Apache-2.0 |
| `issues-enabled` | Pass | GitHub setting |
| `fork-differs` | Doesn't apply | Not a fork |
| `homepage` | Pass | `package.json`, with `https://` |
| `bugs-url` | Pass | `package.json`, with `https://` |
| `extra-keywords` | Pass | `hayward`, `omnilogic`, `pool` and more |
| `transport-keywords` | Pass here, fixed in 1.1.1 | `supports-hap` |
| `not-deprecated` | Pass | npm |
| `not-archived` | Pass | GitHub setting |
| `recent-version` | Pass | 1.2.0-beta.8, 30 December 2026 |
| `no-critical-vulnerabilities` | Pass | `npm audit --omit=dev` finds none. CI checks it |
| `no-high-vulnerabilities` | Pass | Same |
| Friendly code review | Needs the owner | Ask Homebridge to look again after the next stable release |
