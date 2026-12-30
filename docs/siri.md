# Control your pool with Siri

There is nothing to set up in the plugin for Siri. Once your pool is in Apple
Home, Siri can use its tiles.

**No owner has confirmed these phrases on a real pool yet.** Watch the equipment
the first time you use one.

## What to say

"Beta" means you need the newest 1.2.0 beta. The rest is also in 1.1.0.

| Say | What it does | Version |
| --- | --- | --- |
| "Turn on the pool light" | Turns it on. Your controller resumes its last color or show | 1.1.0 |
| "Set the pool light to blue" | Picks the closest color your light has | Beta |
| "Set the pool light to 60 percent" | Dims it, on lights that support it | Beta |
| "Turn on Mardi Gras" | Starts that show, if you [added its switch](light-colors.md#a-switch-for-a-show) | Beta |
| "Set the pool heater to 84 degrees" | Changes the temperature. It doesn't turn the heater on | 1.1.0 |
| "Turn off the pool heater" | Switches the heater off | 1.1.0 |
| "Turn on the waterfall" | Switches it on | 1.1.0 |
| "Turn on the pool pump" | Starts it at its usual speed. In 1.1.0 it always runs at 100% | 1.1.0 |
| "Set the pool pump to 60 percent" | Changes its speed, if you chose a speed slider for it | Beta |

Use the names of your own tiles. Lights, pumps and waterfalls are named after
what your controller calls them. A heater is named after its water, such as
"Pool Heater" or "Spa Heater".

## If Siri picks the wrong thing

- Give the tile a name nothing else has. You can rename it in the Home app.
- Put the pool in a room of its own, so "turn on the lights" in another room
  leaves it alone.
- A pump with a speed slider is a fan in Apple Home, so **"turn off the fans"
  also stops the pump**.

## What Siri can't do

These limits are in the beta:

- **Turn on a fire feature.** It can only turn one off, and only if you chose to
  show it.
- **Turn anything on during service mode.**
- **Go past your limits.** Heaters and pumps stay within the limits set on your
  controller, and heaters never go above 104°F.

Siri needs the internet for this, because the plugin reaches your pool through
Hayward's cloud. When you're away, Apple Home also needs a home hub, such as a
HomePod or Apple TV.

**Siri is not an emergency stop.** Use the controls at the equipment.

For scenes and schedules, see [Automations](automations.md).
