# homebridge-omnilogic-pool

[![npm](https://img.shields.io/npm/v/homebridge-omnilogic-pool?style=for-the-badge&logo=npm)](https://www.npmjs.com/package/homebridge-omnilogic-pool)
[![ci](https://img.shields.io/github/actions/workflow/status/kzaky/OmniLogic/ci.yml?branch=main&style=for-the-badge&label=ci)](https://github.com/kzaky/OmniLogic/actions/workflows/ci.yml)
[![licence](https://img.shields.io/npm/l/homebridge-omnilogic-pool?style=for-the-badge)](LICENSE)
[![Sponsor](https://img.shields.io/badge/sponsor-%E2%9D%A4-db61a2?style=for-the-badge&logo=githubsponsors&logoColor=%23FFFFFF)](https://github.com/sponsors/kzaky)

Put your **Hayward OmniLogic** pool and spa in Apple Home, using the email and
password from the OmniLogic app. There is no controller IP address to find.

It works through Hayward's cloud, so it needs the internet and stops when
Hayward's service is down. If you need control without the internet, choose a
plugin that talks to the controller on your own network.

Needs Homebridge 1.8+ or 2.0 and Node 20, 22 or 24.

> **Status:** unofficial, community-built, not endorsed by Hayward.

## Troubleshooting first

Most setup problems fall into one of these:

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `Hayward rejected the login` | Wrong email or password | Sign in to the OmniLogic app to check them, then update the plugin settings |
| `has no pool controller` | This login has no pool on it | Use the login that shows your pool in the OmniLogic app |
| Plugin loads but no accessories appear | MSP config response was empty | Enable `"debug": true`, restart, open a GitHub issue with the `GetMspConfigFile` log section |
| HomeKit shows the wrong on/off state | Telemetry attribute names differ for your firmware | Open an issue with the `GetTelemetryData` log section |
| `The controller refused the command` | Equipment is busy or unavailable on the controller | Wait for the controller to settle and retry |

A debug log helps when you report a problem. It hides names, addresses, IDs
and any value the plugin doesn't recognize, but read it before you post it.

## Install

```bash
npm install -g homebridge-omnilogic-pool
```

Or via Homebridge UI: search for **Hayward OmniLogic Pool**.

## Quick start (config.json)

The minimum viable config:

```json
{
  "platforms": [
    {
      "platform": "OmniLogicPool",
      "name": "OmniLogic Pool",
      "username": "you@example.com",
      "password": "your-omnilogic-password"
    }
  ]
}
```

That's it. The plugin discovers your Backyard, bodies of water, and
equipment automatically and exposes them as HomeKit accessories.

## Configuration reference

| Option | Default | Description |
| --- | --- | --- |
| `username` | — | OmniLogic account email (required) |
| `password` | — | OmniLogic account password (required) |
| `pollIntervalSeconds` | `30` | Telemetry poll cadence. Min `15`. Values below `30` may trigger Hayward rate limiting. |
| `temperatureUnits` | `F` | `F` or `C` — affects what HomeKit displays for heater setpoints. |
| `maxPoolTemperature` | controller's limit | Highest temperature Apple Home can set for the pool, in your `temperatureUnits`. |
| `maxSpaTemperature` | controller's limit | The same for the spa. |
| `waterTemperatureSensors` | `all` | `all`, `pool` or `none`. |
| `lightShows` | `[]` | Light colors and shows to add as switches, such as `["Deep Blue Sea", "Mardi Gras"]`. The ones your light has are logged at startup. |
| `exposeHeaters` | `true` | Expose heaters as Thermostats. |
| `exposeLights` | `true` | Expose ColorLogic lights as Lightbulbs. |
| `exposePumps` | `true` | Expose filter and auxiliary pumps. |
| `exposeChlorinator` | `true` | Expose the chlorinator as a Switch. |
| `exposeRelays` | `true` | Expose relays (water features, etc.) as Switches. |
| `showFireFeatures` | `false` | Add fire pits and similar as tiles that only turn off. |
| `notFireEquipmentIds` | `[]` | Equipment IDs that only sound like a fire feature. |
| `hideEquipmentIds` | `[]` | Equipment IDs to hide. They are logged at startup. The ID of a pool or spa hides its water temperature sensor. |
| `debug` | `false` | Log an outline of each request and response. |
| `disableLogs` | `false` | Hide this plugin's log lines, except sign-in and settings problems. |

## Supported equipment

| OmniLogic equipment | HomeKit service | Capabilities |
| --- | --- | --- |
| Heater | Thermostat | Off / Heat, target temperature |
| Filter pump | Switch | On/off |
| Auxiliary pump | Switch | On/off |
| Relay | Switch | On/off |
| Chlorinator | Switch | On/off (commands not confirmed on a real chlorinator) |
| ColorLogic light | Lightbulb, plus a Switch per chosen show | On/off (the controller resumes its last show), color and show selection, brightness on V2 lights |
| Body of water (water temp) | Temperature Sensor | Read-only |

## Heat, pumps and fire

- **Heaters** stay within the limits set on your controller, and never go
  above 104°F. You can set lower limits for the pool and the spa.
- **Pumps** stay within the speed limits set on your controller.
- **Fire features can't be turned on** from Apple Home or Siri, because nobody
  may be watching. They are left out unless you turn on *Show Fire Features*.
  Schedules and themes on your OmniLogic controller can still light them.
- Apple Home is not an emergency stop. Use the controls at the equipment.

## One clear pool temperature in Apple Home

Apple Home summarizes a room by combining every temperature in it, so a room
holding the pool, the spa and their heaters shows a range such as 68–102°.
A plugin can't change that summary, but you can control what goes into it:

- Set **Water Temperature Sensors** to *Pool only* in the plugin settings.
- Move *Pool Water Temperature* to its own room in the Home app. Heaters are
  thermostats and count too, so leave them in another room.

The controller can only measure water that is flowing past its sensor. While
the pump is off, the last real reading is shown.

## Authentication

Credentials are exchanged for a session token on first launch and the
token is cached at:

```
<homebridge persist path>/omnilogic-token.json
```

The cache file is written with `0600` permissions and bound to the
configured username — changing the username in `config.json`
invalidates the cache automatically. The token is refreshed
transparently when it expires or is rejected mid-session.

## Security notes

- Your OmniLogic credentials live in plain text in Homebridge's
  `config.json`. That's a Homebridge constraint, not a plugin one —
  protect the file the same way you would for any other Homebridge
  plugin.
- Debug logs hide every value the plugin doesn't recognize, plus your login,
  session token and site ID. Read a log before you share it anyway.
- All API traffic uses HTTPS to `haywardomnilogic.com` and
  `haywardcloud.net`. Certificate
  validation is enabled by default (axios default).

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

Source layout:

```
src/
  index.ts                   # Homebridge entrypoint
  platform.ts                # Dynamic platform: discovery, polling, log silencing
  omnilogic-api.ts           # SOAP/XML client (login, MSP, telemetry, set commands)
  token-store.ts             # Disk-backed token cache (mode 0600, atomic writes)
  settings.ts                # Constants
  errors.ts                  # Plain-language connection and sign-in problems
  log-privacy.ts             # Decides what may appear in the log
  safety.ts                  # Heater and pump limits, fire features
  light-shows.ts             # Which shows each light model has
  types.ts                   # Config + accessory context types
  accessories/
    base-accessory.ts          # Per-accessory SET mutex + post-SET refresh hook
    heater-accessory.ts        # Thermostat
    light-accessory.ts         # Lightbulb (ColorLogic)
    switch-accessory.ts        # Generic on/off (pumps, chlorinator, relays)
    optimistic-value.ts        # Holds a SET until the cloud catches up
    temperature-sensor-accessory.ts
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

## API reference (for contributors)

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

## Disclaimer

Unofficial. Not produced, endorsed, or supported by Hayward
Industries, Inc. "Hayward" and "OmniLogic" are trademarks of their
respective owners. Use at your own risk.

## License

[Apache-2.0](./LICENSE)
