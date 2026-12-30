# Test it on your pool

Our automatic tests use a simulated controller. They can't show that a real
pump or light did what its tile says, so results from owners decide what we
call confirmed. **One result is useful. Stop whenever you like.**

## Before you start

- Stand where you can see the equipment, with Hayward's app open so you can undo
  anything.
- Make sure nobody is in the water.
- Turn off automations for what you're testing.
- **Never test fire features,** or a heater when no water is flowing.
- Leave the chlorinator alone for now. We don't know yet what "off" and "on" do
  to its setting.

## In this order

1. **Look only.** Is everything there? Do the temperature and on/off states
   match Hayward's app?
2. **Change something in Hayward's app.** Does the Home app follow in a minute?
3. **Lights.** On, off, one show, then brightness if you have the slider.
4. **Waterfall.** On, wait a minute, off. Did the tile stay right?
5. **Pump.** Note its speed. Off, then on. Is it the same speed? With a slider,
   try one other speed.
6. **Heater, with the pump running.** Change the temperature by one degree, then
   change it back.

Then send an
[equipment report](https://github.com/kzaky/OmniLogic/issues/new?template=equipment_report.yml).

## What we most need to see

Turn on **Debug Logging** and look for these. The log hides private details, but
read it before you post it.

| What we don't know | How to find out |
| --- | --- |
| Whether the limits for heaters and pumps arrive (`Min-Settable-Water-Temp`, `Max-Pump-Speed`) | Restart Homebridge |
| Your light's model and whether it supports brightness (`Type`, `V2-Active`) | Restart Homebridge |
| Whether service mode is reported (`Backyard`, `state`) | Have a log from before, during and after your next service visit |
| Whether spillover works, and how the controller reports it (`valvePosition`, `whyFilterIsOn`) | Turn spillover on and off in Hayward's app while Debug Logging is on |
| What a fire pit is called (`Function`) | Restart Homebridge |
| Whether the chlorinator reports on and off (`enable`) | Turn it on and off in Hayward's app |
| How an offline controller looks (`Backyard`, `status`) | Have a log from before and after it goes offline |
| Whether the heater says when it is burning (`heaterState`) | A log while it heats, and one after it reaches its temperature |
