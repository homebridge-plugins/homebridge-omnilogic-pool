# Automations

These are ideas, **not yet tried on a real pool**. Watch each one work before
you rely on it. The timers and the two alerts are only in the beta.

To use your voice, see [Control your pool with Siri](siri.md).

**Keep pumps, heaters and the chlorinator out of broad scenes** such as "Good
Night". They depend on each other, and your controller's own schedules know the
right order. For the chlorinator, "on" means enabled, not that it is making
chlorine right now.

## Lights at sunset

1. In the Home app, tap **+**, then **Add Automation**.
2. Choose **A Time of Day Occurs**, then **Sunset**.
3. Pick the pool light and [a color, or one of its shows](light-colors.md). In
   1.1.0 you can only turn it on.
4. Set **Turn Off** to after a few hours.

## Waterfall for an hour

In the plugin's settings, choose **All settings**, then **What to Show**. Add the
waterfall's Equipment ID and 60 minutes under **Turn Off After a Set Time**,
press **Done** and **Save**, and restart Homebridge.

If Homebridge or the internet is down when the hour is up, it's turned off
within about five minutes of both being back, even if that is days later and
something else had turned it on.

The timer can't tell who turned something on. If it goes off and on again at the
pool within about 10 minutes, the old time still counts, so it may turn off early.

## Get a notification when the spa is hot

1. In the plugin's settings, choose **All settings**, then **What to Show**, and
   turn on **Spa Ready Alert**.
2. Press **Done**, then **Save**, and restart Homebridge.
3. In the Home app, find the new sensor. It's named after your spa, such as
   **Spa Ready**.
4. Open its settings and turn on notifications.

The notification says the sensor "opened". **Always check the water before
anyone gets in.**

- **When it opens:** the spa heater is switched on, and the water has been at
  its set temperature for two checks in a row, about a minute. It doesn't matter
  whether you set that temperature in Apple Home or in Hayward's app.
- **When it closes:** you turn the heater off, set it higher, or the water cools
  by 5°F. After that it can open again.
- **It needs moving water.** While the pump is off, the controller can't measure
  the temperature, so nothing changes.
- **If your controller is offline,** Hayward repeats its last values, so the
  alert can be late or missing.
- **No sensor?** Your controller lists no spa with a heater. The log says so.

## Tell me when something is wrong

Turn on **Pool Needs Attention Alert** the same way. The sensor opens when Hayward
lists an alarm or service mode is left on. Closed means that nothing is
reported, not that the water is safe.

## Spa evening

Not yet tried on a real spa.

Make a scene with the spa heater at your temperature and your favorite show.
Start it while you're home. The heater needs the pump running with water going
to the spa, which your controller's own spa mode or theme sets up. Start that
first.

## Pump with a slider

Apple Home has no pump with a slider, so it's shown as a fan. **"Turn off the
fans" also stops the pump.** Put it in a room without fans, and use its name
with Siri. The slider is only in the beta.
