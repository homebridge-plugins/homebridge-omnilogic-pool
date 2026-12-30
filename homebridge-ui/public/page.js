{
  const c = globalThis.choices;
  const $ = (id) => document.getElementById(id);
  const FIND_TIMEOUT_MS = 90_000;
  const TILES_TIMEOUT_MS = 10_000;
  const NO_SERVER =
    'Your pool could not be looked up here. You can still press Save: the plugin finds your pool when Homebridge restarts. To use this button, restart Homebridge and open this page again.';

  let blocks = [];
  let isNew = false;
  let found = null;
  let isEditing = false;
  let search = 0;
  let form = null;
  let checks = 0;
  let themes = [];
  let tiles = [];

  const config = () => blocks[0] ?? c.newSetup();

  /** Hand the settings to Homebridge. Its own Save button stores them. */
  function change(settings) {
    blocks[0] = { ...config(), ...settings };
    updateSaveButton();
    return homebridge.updatePluginConfig(blocks);
  }

  function updateSaveButton() {
    const ready = !form && config().username && config().password;
    if (ready) homebridge.enableSaveButton?.();
    else homebridge.disableSaveButton?.();
  }

  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.filter((child) => child != null));
    return node;
  }

  function tick(label, checked, onChange, list = 'found', describedBy = '') {
    const box = el('input', { type: 'checkbox', checked });
    if (describedBy) box.setAttribute('aria-describedby', describedBy);
    box.addEventListener('change', () => {
      onChange(box.checked);
      const at = boxes(list).indexOf(box);
      if (list === 'found') renderFound();
      else renderThemes();
      // The last box of a list can be gone now.
      (boxes(list)[at] ?? $(list === 'found' ? 'edit' : 'check')).focus();
    });
    return el('label', { className: 'tick' }, box, el('span', { textContent: label }));
  }
  const boxes = (list) => [...$(list).querySelectorAll('input')];

  function itemRow(item) {
    const isFire = c.isFire(config(), item);
    if (!c.canChoose(config(), item)) {
      const overrule = item.fire === 'name'
        ? ` If it does not, add its Equipment ID, ${item.id}, to Not a Fire Feature in All settings.`
        : '';
      return el('li', {}, el('div', { textContent: item.name }),
        el('div', { className: 'hint', textContent: `Left out because it may control a flame.${overrule}` }));
    }
    const shown = c.isShown(config(), item);
    const row = el('li', {}, tick(item.name, shown, (on) => {
      change(c.setShown(config(), found.items, item, on));
    }));
    if (isFire) {
      row.append(el('div', { className: 'hint more', textContent: 'Apple Home can turn it off, never on.' }));
    }
    if (item.kind === 'chlorinator') {
      row.append(el('div', { className: 'hint more', textContent: 'On and off are not confirmed on a real chlorinator yet, so check the OmniLogic app after using it.' }));
    }
    if (item.kind === 'spillover') {
      row.append(el('div', { className: 'hint more', textContent: 'Experimental: not yet tried on a real pool. If your valve is plumbed in reverse, “on” can stop the spillover instead. Turning it off may also stop the pump. Watch the water the first time you use it. A timer on the pump does not cover it: give it its own, with the Equipment ID of this pool or spa.' }));
    }
    if (item.inUse && !shown) {
      row.append(el('div', { className: 'notice', textContent: 'Will be removed from Apple Home.' }));
    }
    if (shown && c.canSlide(config(), item)) {
      row.append(el('div', { className: 'more' },
        tick('Speed slider', c.hasSlider(config(), item), (on) => change(c.setSlider(config(), item, on))),
        el('div', { className: 'hint', textContent: 'Apple Home then shows it as a fan. Not yet tried on a real pump.' })));
    }
    return row;
  }

  function showTicks(shows) {
    return el('div', { className: 'shows' }, ...shows.map((name) =>
      tick(name, c.hasShow(config(), name), (on) => change(c.setShow(config(), name, on)))));
  }

  function showsSection(openLists) {
    const lights = found.items.filter((i) => i.kind === 'light');
    const lost = c.unavailableShows(config(), found.items);
    if (!lights.length && !lost.length) return null;
    const section = el('div', {}, el('h2', { textContent: 'Light shows' }),
      el('p', { className: 'hint', textContent: 'Each show you tick adds a switch to the light.' }));
    c.showLists(found.items).forEach(({ lights: names, shows }, i) => {
      const pick = (moving) => shows.filter((s) => s.moving === moving).map((s) => s.name);
      const on = shows.filter((s) => c.hasShow(config(), s.name)).length;
      section.append(el('details', { open: openLists[i] },
        el('summary', { textContent: `${names.join(', ')}: ${on} of ${shows.length} shows` }),
        el('h3', { textContent: 'Moving shows' }), showTicks(pick(true)),
        el('h3', { textContent: 'Colors' }),
        el('p', { className: 'hint', textContent: 'The color wheel in Apple Home also picks these.' }),
        showTicks(pick(false))));
    });
    for (const light of lights.filter((l) => !l.shows.length)) {
      section.append(el('p', { textContent: `${light.name}: this plugin does not know this light’s shows yet. It can still be turned on and off. The Homebridge log names its model when the plugin starts; please report it so its shows can be added.` }));
    }
    if (lost.length) {
      section.append(el('h3', { textContent: 'Not available on your lights' }), showTicks(lost));
    }
    return section;
  }

  function renderFound() {
    const section = $('found');
    section.hidden = !found;
    warnRemoved();
    if (!found) return;
    const openLists = [...section.querySelectorAll('details')].map((d) => d.open);
    const { items, unsupported } = found;
    const shown = items.filter((i) => c.isShown(config(), i));
    const left = items.filter((i) => !c.isShown(config(), i));
    const names = (list) => list.map((i) => i.name).join(', ');

    const button = el('button', {
      id: 'edit', className: 'btn btn-link px-0', type: 'button',
      textContent: isEditing ? 'Done' : 'Change what appears',
    });
    button.setAttribute('aria-expanded', String(isEditing));
    button.addEventListener('click', () => {
      isEditing = !isEditing;
      renderFound();
      $('edit').focus();
    });

    section.replaceChildren(
      el('h2', { id: 'count', textContent: `${shown.length} item${shown.length === 1 ? '' : 's'} from your pool will appear in Apple Home` }),
      el('ul', { className: isEditing ? '' : 'short' }, ...(isEditing ? items.map(itemRow) : shown.map((i) => el('li', { textContent: i.name })))),
      ...[
        !isEditing && left.length && el('p', { textContent: `Left out: ${names(left)}.` }),
        isEditing && showsSection(openLists),
        unsupported.length && el('p', { textContent: `Found, but not supported yet: ${unsupported.join(', ')}.` }),
      ].filter(Boolean),
      button,
    );
  }

  /** Outside the list, so it stays in view until Save and is read out once. */
  function warnRemoved() {
    const goneThemes = c.themeRows(config(), themes, tiles).filter((t) => t.isLeaving);
    const names = [...c.removed(config(), found?.items ?? []), ...goneThemes].map((i) => i.name);
    const text = names.length
      ? `Will be removed from Apple Home when you save and restart: ${names.join(', ')}. Rooms, scenes and automations that use ${names.length === 1 ? 'it' : 'them'} will be lost.`
      : '';
    if ($('removed').textContent !== text) $('removed').textContent = text;
  }

  function say(text) {
    $('message').textContent = text;
  }

  function forgetSearch() {
    search += 1;
    found = null;
    isEditing = false;
    $('find').disabled = false;
    say('');
    renderFound();
  }

  /** The tiles that exist now, so the page can warn before one is removed. */
  async function currentTiles() {
    try {
      return (await inTime(homebridge.getCachedAccessories(), TILES_TIMEOUT_MS)).map((a) => a.context);
    } catch {
      return [];
    }
  }

  function inTime(answer, ms) {
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('late')), ms);
    });
    return Promise.race([answer, late]).finally(() => clearTimeout(timer));
  }

  async function find() {
    const { username, password } = config();
    forgetSearch();
    if (!username || !password) {
      say('Enter your email and password.');
      $(username ? 'password' : 'email').focus();
      return;
    }
    const mine = search;
    $('find').disabled = true;
    say('Looking for your pool. This can take a minute.');
    const reply = await currentTiles()
      .then((tiles) => inTime(
        homebridge.request('/find', { username, password, tiles }), FIND_TIMEOUT_MS,
      ))
      .catch(() => ({ ok: false, message: NO_SERVER }));
    // The login was changed meanwhile, so this answer is about another one.
    if (mine !== search) return;
    $('find').disabled = false;
    say(reply.ok ? 'Found your pool.' : reply.message);
    if (reply.ok) found = reply;
    renderFound();
  }

  function renderThemes() {
    warnRemoved();
    const rows = c.themeRows(config(), themes, tiles);
    const needsAddress = !config().controllerAddress && rows.some((t) => t.on || t.was);
    $('themes').replaceChildren(...(rows.length ? [
      el('h3', { textContent: 'Themes' }),
      ...(needsAddress ? [el('p', { className: 'notice', textContent: 'Your themes need the controller address. Without it, their tiles stay in Apple Home but show No Response.' })] : []),
      el('p', { className: 'hint', textContent: 'Not yet tried on a real controller. Each theme you tick becomes a switch. A theme does everything you put in it, so it can start pumps and heaters, and also from an automation when nobody is there. Turning it off should turn off everything in it.' }),
      el('ul', {}, ...rows.map(themeRow)),
    ] : []));
  }

  function themeRow(theme) {
    const notes = [];
    const note = (className, textContent) =>
      notes.push(el('div', { id: `theme-${theme.id}-${notes.length}`, className, textContent }));
    if (theme.was) {
      note('notice', `This was “${theme.was}” when you chose it. Tick it if you want this theme instead. Until then, Apple Home can’t turn it on.`);
    }
    if (theme.offOnly) note('hint more', `Apple Home can turn it off, not on. ${theme.offOnly}`);
    if (theme.isLeaving) note('notice', 'Will be removed from Apple Home.');
    const choose = (want) => change(c.setTheme(config(), theme, want));
    const row = el('li', {}, tick(theme.name, theme.on, choose, 'themes', notes.map((n) => n.id).join(' ')), ...notes);
    if (theme.was) {
      // It isn't ticked, so there is nothing to untick.
      const remove = el('button', { type: 'button', className: 'more', textContent: `Remove “${theme.was}”` });
      remove.addEventListener('click', () => {
        choose(false);
        const at = [...$('themes').querySelectorAll('li')].indexOf(row);
        renderThemes();
        ($('themes').querySelectorAll('li')[at]?.querySelector('input') ?? $('check')).focus();
      });
      row.append(remove);
    }
    return row;
  }

  const themesFound = (n) =>
    (n ? `It lists ${n} theme${n === 1 ? '' : 's'}, shown below.` : 'It lists no themes.');

  const checkedWith = () =>
    JSON.stringify([config().username, config().controllerAddress, c.themeRules(config())]);

  /** What Check said depends on the address and the login. */
  function forgetCheck() {
    checks += 1;
    $('check').disabled = false;
    $('check-message').textContent = '';
    themes = [];
    renderThemes();
  }

  async function check() {
    if ($('check').disabled) return;
    const hadFocus = document.activeElement === $('check');
    forgetCheck();
    const mine = checks;
    $('check').disabled = true;
    $('check-message').textContent = 'Checking. This can take half a minute.';
    const { username, controllerAddress: address } = config();
    tiles = await currentTiles();
    const reply = await inTime(
      homebridge.request('/check', { username, address, tiles, config: c.themeRules(config()) }), FIND_TIMEOUT_MS,
    )
      .catch(() => ({ ok: false, message: 'The address could not be checked here. Restart Homebridge and open this page again. Your pool still works through Hayward.' }));
    // Something was changed meanwhile.
    if (mine !== checks) return;
    $('check').disabled = false;
    // A button loses it while it is disabled.
    if (hadFocus && [document.body, $('check')].includes(document.activeElement)) $('check').focus();
    $('check-message').textContent = reply.ok
      ? `This is your pool’s controller. ${themesFound(reply.themes.length)}`
      : reply.message;
    if (reply.ok) themes = reply.themes;
    renderThemes();
  }

  async function showReport() {
    const reply = await inTime(homebridge.request('/report'), TILES_TIMEOUT_MS)
      .catch(() => ({ ok: false, isOut: true }));
    $('report-box').hidden = !reply.ok;
    $('report-text').value = reply.ok ? reply.report : '';
    $('report-message').textContent = reply.ok
      ? `Made ${new Date(reply.at).toLocaleString()}.`
      : reply.isOut
        ? 'The report could not be loaded here. Restart Homebridge and open this page again.'
        : 'There is no report yet. The plugin makes one when it starts, so save your settings, restart Homebridge and look again.';
  }

  /** Browsers only offer the clipboard on https pages, which Homebridge often isn't. */
  async function copyReport() {
    const text = $('report-text');
    let done;
    try {
      await navigator.clipboard.writeText(text.value);
      done = true;
    } catch {
      text.focus();
      text.select();
      done = document.execCommand('copy');
      if (done) $('copy').focus();
    }
    $('report-message').textContent = done
      ? 'Copied.'
      : 'Your browser did not allow copying. The report is selected, so copy it yourself.';
  }

  function render() {
    $('address').value = config().controllerAddress ?? '';
    $('email').value = config().username ?? '';
    $('password').value = config().password ?? '';
    const steps = isNew
      ? [
        'Press Save.',
        'If Homebridge offers a child bridge, accept it. Then a problem with one plugin can’t slow down the others.',
        'Restart Homebridge when it asks.',
        'If you chose a child bridge, open the plugin’s menu, show its QR code, and scan it with the Home app.',
      ]
      : ['Press Save.', 'Restart Homebridge when it asks.'];
    $('steps').replaceChildren(...steps.map((textContent) => el('li', { textContent })));
    renderFound();
    updateSaveButton();
  }

  async function openFull() {
    const schema = await homebridge.getPluginConfigSchema();
    const apply = (values) => {
      const { username, password } = config();
      const before = checkedWith();
      change(c.fromForm(schema.schema, values));
      if (checkedWith() !== before) forgetCheck();
      if (config().username !== username || config().password !== password) forgetSearch();
    };
    const close = (values) => {
      form.end();
      form = null;
      apply(values);
      showFull(false);
      render();
      $('all').focus();
    };
    // Not showSchemaForm(): that one drops settings the form doesn't know. This
    // one reports typing a moment late, so Save waits until Done is pressed.
    form = homebridge.createForm(schema, { ...config() }, undefined, 'Done');
    form.onChange(apply);
    form.onCancel(close);
    form.onSubmit(close);
    showFull(true);
    updateSaveButton();
  }

  function showFull(open) {
    $('full').hidden = !open;
    $('simple').hidden = open;
  }

  async function start() {
    blocks = await homebridge.getPluginConfig();
    isNew = !blocks.length;
    for (const [id, key] of [['email', 'username'], ['password', 'password']]) {
      $(id).addEventListener('input', () => {
        const value = $(id).value;
        change({ [key]: key === 'username' ? value.trim() : value });
        forgetSearch();
        if (key === 'username') forgetCheck();
      });
    }
    $('address').addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      void check();
    });
    $('address').addEventListener('input', () => {
      change({ controllerAddress: $('address').value.trim() });
      forgetCheck();
    });
    $('check').addEventListener('click', () => void check());
    $('login').addEventListener('submit', (event) => {
      event.preventDefault();
      void find();
    });
    $('report').addEventListener('click', () => void showReport());
    $('copy').addEventListener('click', () => void copyReport());
    $('all').addEventListener('click', () => void openFull());
    render();
    if (!config().themes) return;
    $('home').open = !!config().themes.length;
    tiles = await currentTiles();
    renderThemes();
  }

  homebridge.addEventListener('ready', () => void start());
}
