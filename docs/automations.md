# Automations and Siri

These are ideas, **not yet tried on a real pool**. Watch each one work before
you rely on it.

**Keep pumps, heaters and the chlorinator out of broad scenes** such as "Good
Night". They depend on each other, and your controller's own schedules know the
right order. For the chlorinator, "on" means enabled, not that it is making
chlorine right now.

## Say it to Siri

- "Turn on the pool light."
- "Set the pool heater to 84 degrees." (Not yet tried on a real heater.)
- "Is the waterfall on?"
- "Turn on Deep Blue Sea," after you pick that show in the settings.

Siri uses the tile's name. If two are alike, rename one in the Home app.

## Lights at sunset

1. In the Home app, tap **+**, then **Add Automation**.
2. Choose **A Time of Day Occurs**, then **Sunset**.
3. Pick the pool light and a color, or one of its shows. If you pick both, the
   show wins.
4. Set **Turn Off** to after a few hours.

## Waterfall for an hour

In the plugin's settings, open **What to Show**, add the waterfall's Equipment ID
and 60 minutes under **Turn Off After a Set Time**, and restart. If Homebridge or
the internet is down at that moment, it's turned off within about five minutes of
both being back, even if that is days later and something else had turned it on.

The timer can't tell who turned something on. If it goes off and on again at the
pool within about 10 minutes, the old time still counts, so it may turn off early.

## Tell me when the spa is ready

1. In the plugin's settings, turn on **Spa Ready Alert** and restart.
2. In the Home app, open the new **Spa Ready** sensor's settings and turn on
   notifications.

The notification says the sensor "opened". It opens once each time the spa
warms up. Always check the water before anyone gets in.

## Tell me when something is wrong

Turn on **Pool Needs Attention Alert** the same way. Closed means that nothing is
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
with Siri.
