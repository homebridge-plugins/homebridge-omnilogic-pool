# homebridge-omnilogic-pool

[![verified-by-homebridge](https://img.shields.io/badge/homebridge-verified-blueviolet?color=%23491F59&style=for-the-badge&logoColor=%23FFFFFF&logo=homebridge)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)
[![npm](https://img.shields.io/npm/v/homebridge-omnilogic-pool?style=for-the-badge&logo=npm)](https://www.npmjs.com/package/homebridge-omnilogic-pool)
[![ci](https://img.shields.io/github/actions/workflow/status/kzaky/OmniLogic/ci.yml?branch=main&style=for-the-badge&label=ci)](https://github.com/kzaky/OmniLogic/actions/workflows/ci.yml)
[![licence](https://img.shields.io/npm/l/homebridge-omnilogic-pool?style=for-the-badge)](LICENSE)
[![Sponsor](https://img.shields.io/badge/sponsor-%E2%9D%A4-db61a2?style=for-the-badge&logo=githubsponsors&logoColor=%23FFFFFF)](https://github.com/sponsors/kzaky)

A modern [Homebridge](https://homebridge.io) plugin for the
**Hayward OmniLogic** pool/spa controller.

Supports Node 20 / 22 / 24 and Homebridge 1.8+ / 2.0. Replaces the
unmaintained `homebridge-omnilogic` plugin which only ran on legacy
Node versions.

> **Status:** unofficial, community-built, not endorsed by Hayward.

## Troubleshooting first

Most setup problems fall into one of these:

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `login failed (Status=…)` | Wrong credentials, or account doesn't have access to the site | Verify in the OmniLogic mobile app, then update `username`/`password` |
| Plugin loads but no accessories appear | MSP config response was empty | Enable `"debug": true`, restart, attach the redacted `GetMspConfigFile` log section to a GitHub issue |
| HomeKit shows the wrong on/off state | Telemetry attribute names differ for your firmware | Open an issue with the redacted `GetTelemetryData` response |
| Heater set rejected (`Status=…`) | Equipment is busy or unavailable on the controller | Wait for the controller to settle and retry |

Always run with `"debug": true` when filing a bug. Passwords and
session tokens are **redacted automatically** before logs are emitted.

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
| `waterTemperatureSensors` | `all` | `all`, `pool` or `none`. |
| `lightShows` | `[]` | Light colors and shows to add as switches, such as `["Deep Blue Sea", "Mardi Gras"]`. The ones your light has are logged at startup. |
| `exposeHeaters` | `true` | Expose heaters as Thermostats. |
| `exposeLights` | `true` | Expose ColorLogic lights as Lightbulbs. |
| `exposePumps` | `true` | Expose filter and auxiliary pumps. |
| `exposeChlorinator` | `true` | Expose the chlorinator as a Switch. |
| `exposeRelays` | `true` | Expose relays (water features, etc.) as Switches. |
| `hideEquipmentIds` | `[]` | OmniLogic system IDs to hide from HomeKit. The IDs are logged at startup. A body of water's `BoW id` hides its water temperature sensor. |
| `debug` | `false` | Verbose SOAP request/response logging (auto-redacted). |
| `disableLogs` | `false` | Suppress every log line emitted by this plugin. |

## Supported equipment

| OmniLogic equipment | HomeKit service | Capabilities |
| --- | --- | --- |
| Heater | Thermostat | Off / Heat, target temperature |
| Filter pump | Switch | On/off |
| Auxiliary pump | Switch | On/off |
| Relay | Switch | On/off |
| Chlorinator | Switch | On/off (status only on some firmwares) |
| ColorLogic light | Lightbulb, plus a Switch per chosen show | On/off (the controller resumes its last show), color and show selection, brightness on V2 lights |
| Body of water (water temp) | Temperature Sensor | Read-only |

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
- `"debug": true` is **safe to use**: `Password`, `Token`, `UserID`,
  and `UserId` fields are masked before any log line is emitted.
  Verify before sharing if you've configured custom log sinks.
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
