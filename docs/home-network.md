# Use your pool when the internet is down

**This is optional.** Without a controller address, the plugin works through
Hayward's cloud alone, as it always has.

With the address, the plugin still uses Hayward first. When Hayward can't be
reached, it talks to your controller over your home network until Hayward is back.

> **Not confirmed on a real controller yet.** We tested this on a simulated
> controller. Three open-source projects that use the same messages were our
> guide. [Tell us how it goes](testing.md#the-home-network-with-the-pool-closed).

## What you need

- A controller with firmware **5.2 or newer** (`R0502000`). The plugin checks.
- Homebridge and the controller on the same home network. Some routers keep Wi-Fi
  and wired devices apart; they have to reach each other.
- One start with Hayward working, so the plugin knows your pool.

## Set it up

1. Find the controller's address in your router's list of devices. It looks like
   `192.168.1.50`.
2. In your router, give the controller a **fixed address**, often called a DHCP
   reservation. Otherwise it can change.
3. In the plugin's settings, open **If the internet goes down**, enter the
   address and press **Check**. This only reads.
4. Save, and restart Homebridge.

**Keep it private.** The controller asks for no password on your home network,
so any device there can control it. Keep it off guest networks, and never forward
its port (UDP 10444) on your router.

## What happens in an outage

- Hayward runs everything while it works. The plugin also reads the controller at
  every check, so that it is ready.
- The plugin switches after two failed checks, usually within two minutes, or
  after one if Hayward is down and asks for a longer break. A
  rejected password or a refused command never makes it switch.
- It goes back by itself once Hayward answers twice and shows the same as the
  controller. If Hayward asked for a break, the plugin waits that long first, up to
  an hour. If Hayward keeps failing again, it has to answer up to eight times. The log has one line for each switch.
- It also works if Homebridge restarts during the outage. Your tiles stay the
  same.
- Limits for heaters and pumps, service mode, off timers and Spa Ready work the
  same way. Fire features still can't be turned on.
- **The chlorinator and spillover can only be turned off,** not on, until Hayward is
  back.
- **Pool Needs Attention can't see alarms,** because they only come from Hayward.
  It shows No Response, unless service mode is on.

**It only controls the pool it knows.** The plugin compares the equipment at
the address with yours first. If they differ, it sends nothing and says so
in the log. If you changed or renamed equipment, restart Homebridge while Hayward
works.

**If it's unclear whether a command arrived,** the plugin doesn't repeat it the
other way. When the controller confirms a command, that means the message
arrived. The next check shows what the equipment did.

**"Off" is the exception.** If Hayward refuses it, fails or is slow, the plugin
also sends it over your home network. In the two minutes after any "off", even one
that Hayward accepted, the plugin looks at the controller. If the equipment is still
on, it sends "off" again, up to four times. A pump that is stopping or cooling a
heater down is left alone.

**So for about two minutes after an "off" in Apple Home,** the plugin can undo
anything else that turns the same equipment on: the controller, a schedule,
Hayward's app, or a heater that needs the pump. Turning it on in Apple Home always
ends this. If a schedule was undone, turn the equipment on again yourself.

**When the controller itself is offline at Hayward,** Hayward can go on sending an old
status. The plugin doesn't switch then. It says once in the log that the two
differ.

**A heater** is only turned on at home after the controller shows a temperature
within your maximum.

**A wrong address does no harm.** Hayward keeps working as before, and the log
has one line about it.

## If Check doesn't work

| What it says | What to do |
| --- | --- |
| It did not answer | Check the address in your router. Make sure that both devices can reach each other |
| It has other equipment than your pool | The address belongs to another controller, or you changed equipment. Restart Homebridge while Hayward works, then try again |
| It has older firmware | Leave the address empty. Hayward keeps working |
| It has to load your pool from Hayward once | Save, restart Homebridge, then try again |
