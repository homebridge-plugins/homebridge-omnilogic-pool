'use strict';
// A plain stand-in until the design is ready. It asks the plugin, never Hayward.
const $ = (id) => document.getElementById(id);
const EVERY_MS = 5000;
let timer;
let last = null;

const make = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
const degrees = (f, units) => `${Math.round(units === 'C' ? ((f - 32) * 5) / 9 : f)}°`;
const time = (at) => {
  const date = new Date(at);
  const isToday = date.toDateString() === new Date().toDateString();
  // Yesterday's 5:00 must not look like today's.
  const day = isToday ? {} : { weekday: 'short', month: 'short', day: 'numeric' };
  return date.toLocaleString([], { ...day, hour: 'numeric', minute: '2-digit' });
};

function describe(item, state) {
  const was = state.status === 'old' ? 'Was ' : '';
  if (item.doing === 'paused') return `${was}${was ? 'paused' : 'Paused'} by the controller`;
  if (item.on === undefined) return 'Not known';
  const more = [];
  if (item.doing) more.push(item.doing);
  if (item.heating) more.push(item.on ? 'heating' : 'but still heating');
  if (item.on && item.speed) more.push(`${item.speed}%`);
  if (item.on && item.show) more.push(item.show);
  if (item.on && item.targetF) more.push(`set to ${degrees(item.targetF, state.units)}`);
  if (item.on && item.offAt && !was) more.push(item.offAt > state.now ? `off at ${time(item.offAt)}` : 'turning off');
  const word = item.on ? 'on' : 'off';
  return [was ? was + word : word[0].toUpperCase() + word.slice(1), ...more].join(', ');
}

function show(state) {
  last = state;
  $('pair').hidden = true;
  $('pool').hidden = false;
  $('pool').className = state.status;
  $('name').textContent = state.pool || 'Your pool';
  const parts = [{
    starting: 'Waiting for your pool.',
    live: `Checked at ${time(state.seenAt)}.`,
    old: `No recent answer. This is from ${time(state.seenAt)}.`,
  }[state.status]];
  if (state.service) parts.push('Service mode is on.');
  if (state.atHome) parts.push("Hayward can't be reached, so this comes from your controller at home.");
  $('status').textContent = parts.join(' ');
  $('waters').replaceChildren(...state.waters.map((w) => {
    const box = make('div', w.name);
    box.append(make('strong', w.tempF === undefined ? '--' : degrees(w.tempF, state.units)));
    if (w.tempFrom) box.append(`At ${time(w.tempFrom)}, when water last flowed`);
    return box;
  }));
  $('items').replaceChildren(...state.items.map((item) => {
    const row = make('li', '');
    row.append(make('span', item.name), make('span', describe(item, state)));
    return row;
  }));
}

async function refresh() {
  clearTimeout(timer);
  try {
    const reply = await fetch('state');
    if (reply.status === 401) {
      last = null;
      $('pool').hidden = true;
      $('pair').hidden = false;
      return;
    }
    if (!reply.ok) throw new Error(String(reply.status));
    show(await reply.json());
  } catch {
    if (last) show({ ...last, status: last.status === 'starting' ? 'starting' : 'old' });
    $('pool').hidden = false;
    $('status').textContent = `Can't reach Homebridge.${last?.seenAt ? ` This is from ${time(last.seenAt)}.` : ''}`;
  }
  timer = setTimeout(refresh, EVERY_MS);
}

$('pair').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('pair-message').textContent = '';
  try {
    const reply = await fetch('pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: $('passcode').value }),
    });
    if (reply.ok) {
      $('passcode').value = '';
      return refresh();
    }
    const { seconds } = await reply.json();
    $('pair-message').textContent = seconds
      ? `Too many tries. Wait ${seconds < 90 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minutes`}.`
      : "That passcode isn't right.";
  } catch {
    $('pair-message').textContent = "Can't reach Homebridge.";
  }
});
// A phone stops timers while it sleeps, so look at once when it wakes up.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !$('pool').hidden) refresh();
});
refresh();
