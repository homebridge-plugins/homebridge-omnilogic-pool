# Which OmniLogic plugin suits you?

Four Homebridge plugins support Hayward OmniLogic. This compares what each says
in its published package, checked on 30 December 2026. We haven't tested the
others. Spotted a mistake?
[Tell us](https://github.com/kzaky/OmniLogic/issues/new/choose) and we'll fix it.

The big difference is the route. This plugin uses **Hayward's cloud**, like the
OmniLogic app does. The others talk to the controller **on your home network**.
Neither depends on which controller you own.

| | This plugin (beta) | [OmniLogicLocal][l] 1.2.0 | [OmniLogic Controls][c] 1.3.0 | [homebridge-omnilogic][o] 1.0.0 |
| --- | --- | --- | --- | --- |
| **You need** | OmniLogic login | Controller address | Controller address | Controller address |
| **Works without the internet** | [Planned][offline] | Yes | Yes | Yes |
| **Works when Homebridge can't reach the controller** | Yes | No | No | No |
| **Homebridge** | 1.8 or 2 | 2 | 1.6 or 2 | 1.6 or 2 |
| **Adding equipment** | Automatic | Choose from a list | Automatic | Automatic |
| **Pump** | Switch or speed slider | Switch or speed slider | Speed slider | No |
| **Lights** | Color wheel, brightness, shows | Color, brightness, shows | Color, brightness, shows | No |
| **Heater** | Thermostat | Thermostat | No | No |
| **Turns off after a set time** | Lights, pumps, heaters, relays | Yes | No | No |
| **Tells you when the spa is ready** | Yes | No | No | No |
| **Tells you when the pool needs attention** | Yes | No | No | No |
| **Waterfalls and relays** | Yes | Yes | No | No |
| **Themes** | [Planned][themes] | Yes | No | Yes |
| **Air temperature** | Yes | Yes | No | No |

**Choose this plugin** if you want to sign in and be done, you're on Homebridge
1.8, or Homebridge can't reach your controller.

**Choose OmniLogicLocal** if you need control when the internet is down, or themes,
today, and your setup meets its requirements. We're working on both.

To switch, install the new plugin, check it works, then remove the old one.
Rooms and automations don't move across, so set those up again.

[offline]: https://github.com/kzaky/OmniLogic/issues/64
[themes]: https://github.com/kzaky/OmniLogic/issues/65
[l]: https://www.npmjs.com/package/@rygine/homebridge-omnilogic-local
[c]: https://www.npmjs.com/package/homebridge-omnilogic-controls
[o]: https://www.npmjs.com/package/homebridge-omnilogic
