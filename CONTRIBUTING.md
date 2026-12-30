# Contributing

Bug reports, equipment reports and pull requests are welcome.

- **No controller needed for most work.** The tests run the plugin on real
  Homebridge classes against a simulated controller.
- **A passing test is not proof that real equipment obeys.** Say in your pull
  request what was tried on a real controller, with its firmware version, and
  what was only simulated.
- **Never post raw logs or test data from a real account.** Remove emails,
  tokens, user IDs, site names, addresses and `MspSystemID` first.
- **Changed what users see?** Update `CHANGELOG.md` and the guides in `docs/`.

## Development

```bash
git clone https://github.com/kzaky/OmniLogic.git
cd OmniLogic
npm install
npm run build      # one-shot compile
npm run lint
npm test
npm run dev        # tsc --watch + node --watch homebridge -I -D
```

Where things are:

```
src/
  index.ts             # Homebridge entry point
  platform.ts          # Finds equipment, keeps tiles, checks for changes
  omnilogic-api.ts     # Messages to and from Hayward
  session.ts           # Signing in, and how often
  token-store.ts       # Saves the session (readable only by its owner)
  errors.ts            # Problems in plain words
  log-privacy.ts       # Decides what may appear in the log
  safety.ts            # Heater and pump limits, fire features
  names.ts             # Gives new tiles distinct names
  light-shows.ts       # Which shows each light model has
  accessories/         # One file for each kind of tile
tests/
  fake-cloud.ts        # The simulated controller
  harness.ts           # Runs the plugin on real Homebridge classes
```

## Releasing

The publish workflow (`.github/workflows/publish.yml`) triggers on
`v*.*.*` tags:

1. On a branch, bump the version (`npm version 1.2.3 --no-git-tag-version`
   updates `package.json` and `package-lock.json` together) and add a
   `## [1.2.3] - YYYY-MM-DD` section to `CHANGELOG.md`.
2. Open a PR, wait for CI, merge to `main`.
3. `git fetch origin && git tag v1.2.3 origin/main && git push origin v1.2.3`.
4. The workflow runs lint, tests and build, verifies the tag matches the
   `package.json` version, publishes to npm with provenance, and creates the
   GitHub Release from the CHANGELOG section. Versions with a `-` (such as
   `1.3.0-beta.1`) go to the `beta` dist-tag.

If a release fails, run the workflow by hand with that tag and `dry-run` off.

Required setup:

- On npm, a trusted publisher for the package: GitHub Actions, repository
  `kzaky/OmniLogic`, workflow `publish.yml`, environment `npm-publish`, with
  `npm publish` allowed. No npm token is needed.
- A GitHub Environment named `npm-publish`. Add yourself as a required
  reviewer if you want manual approval on every release.

## API reference 

Login and token refresh are JSON calls to
`https://services-gamma.haywardcloud.net/auth-service/v2`. Everything else is
an XML `<Request>` posted to
`https://www.haywardomnilogic.com/HAAPI/HomeAutomation/API.ashx`, with the
token and site ID as HTTP headers. This plugin implements requests directly
with `axios` + `fast-xml-parser`. Methods used:

- `GetSiteList`
- `GetMspConfigFile`
- `GetTelemetryData`
- `SetHeaterEnable`
- `SetUIHeaterCmd`
- `SetUIEquipmentCmd`
- `SetStandAloneLightShow` / `SetStandAloneLightShowV2`

The MSP and telemetry responses wrap the meaningful payload as a
string-encoded XML fragment inside a `<Parameter dataType="XML">`
element. The client handles both the inline-element and string-XML
forms.
