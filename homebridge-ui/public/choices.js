// What the settings mean for each item found, and how a tick changes them.
// Settings are only ever added or replaced: the Homebridge UI ignores a removed
// one. Each change is returned as the settings to replace.
{
  const EXPOSE = {
    heater: 'exposeHeaters',
    light: 'exposeLights',
    pump: 'exposePumps',
    relay: 'exposeRelays',
    chlorinator: 'exposeChlorinator',
  };
  const list = (value) => (Array.isArray(value) ? value : []);
  const withItem = (value, item) => (list(value).includes(item) ? list(value) : [...list(value), item]);
  const without = (value, item) => list(value).filter((v) => v !== item);

  const isKindOn = (config, item) => {
    if (item.kind === 'spillover') return list(config.spilloverIds).includes(item.id);
    if (item.kind === 'airTemperature') return !!config.showAirTemperature;
    if (item.kind === 'temperature') {
      const sensors = config.waterTemperatureSensors ?? 'all';
      return sensors === 'all' || (sensors === 'pool' && !item.spa);
    }
    return config[EXPOSE[item.kind]] !== false;
  };
  const kindOn = (item) => {
    if (item.kind === 'airTemperature') return { showAirTemperature: true };
    if (item.kind === 'temperature') return { waterTemperatureSensors: 'all' };
    return { [EXPOSE[item.kind]]: true };
  };

  const isFire = (config, item, why = item.fire) =>
    why === 'type' ||
    (why === 'name' && !list(config.notFireEquipmentIds).includes(item.id));
  /** Fire features get no tick unless the owner already asked for off-only tiles. */
  const canChoose = (config, item) =>
    !isFire(config, item) || item.inUse || !!config.showFireFeatures;

  const isShown = (config, item) =>
    isKindOn(config, item) &&
    // It shares its ID with the water temperature, which is what hiding means.
    (item.kind === 'spillover' || !list(config.hideEquipmentIds).includes(item.id)) &&
    canChoose(config, item);

  /** Tiles that these settings take away. */
  const removed = (config, items) => items.filter((i) => i.inUse && !isShown(config, i));

  function setShown(config, items, item, show) {
    if (!canChoose(config, item)) return {};
    if (item.kind === 'spillover') {
      return { spilloverIds: (show ? withItem : without)(config.spilloverIds, item.id) };
    }
    if (!show) return { hideEquipmentIds: withItem(config.hideEquipmentIds, item.id) };
    const change = { hideEquipmentIds: without(config.hideEquipmentIds, item.id) };
    if (isKindOn(config, item)) return change;
    // Turning on its kind would show the others too, so hide those.
    Object.assign(change, kindOn(item));
    for (const other of items) {
      const appears = !isShown(config, other) && isShown({ ...config, ...change }, other);
      if (other.id !== item.id && appears) {
        change.hideEquipmentIds = withItem(change.hideEquipmentIds, other.id);
      }
    }
    return change;
  }

  const canSlide = (config, item) => 
    !!item.slider && !isFire(config, item, item.fire ?? item.sliderFire);
  const hasSlider = (config, item) => list(config.pumpSliderEquipmentIds).includes(item.id);
  const setSlider = (config, item, on) => ({
    pumpSliderEquipmentIds: (on ? withItem : without)(config.pumpSliderEquipmentIds, item.id),
  });

  /** Lights with the same shows share one list, because the setting is shared. */
  function showLists(items) {
    const lists = new Map();
    for (const light of items.filter((i) => i.shows?.length)) {
      const key = light.shows.map((s) => s.name).join();
      if (!lists.has(key)) lists.set(key, { lights: [], shows: light.shows });
      lists.get(key).lights.push(light.name);
    }
    return [...lists.values()];
  }
  const unavailableShows = (config, items) => {
    const known = new Set(items.flatMap((i) => i.shows ?? []).map((s) => s.name));
    return list(config.lightShows).filter((name) => !known.has(name));
  };
  const hasShow = (config, name) => list(config.lightShows).includes(name);
  const setShow = (config, name, on) => ({
    lightShows: (on ? withItem : without)(config.lightShows, name),
  });

  /**
   * The name is saved too: the controller can give an old ID to a new theme, and
   * the owner has to choose that one again.
   */
  const setTheme = (config, theme, on) => ({
    themes: [
      ...list(config.themes).filter((t) => t?.id !== theme.id),
      ...(on ? [{ id: theme.id, ...(theme.realName && { name: theme.realName }) }] : []),
    ],
  });
  /** Themes the controller listed, and ones chosen before that it didn't. */
  function themeRows(config, listed, tiles) {
    const inHome = tiles.filter((t) => t?.kind === 'theme');
    const chosen = list(config.themes).filter((t) => t?.id);
    const ids = new Set([...listed.map((t) => t.id), ...chosen.map((t) => t.id), ...inHome.map((t) => t.equipmentId)]);
    return [...ids].map((id) => {
      const now = listed.find((t) => t.id === id);
      const tile = inHome.find((t) => t.equipmentId === id);
      const choice = chosen.find((t) => t.id === id);
      const before = choice && (choice.name ?? tile?.equipmentName);
      const realName = now?.name ?? before ?? tile?.equipmentName;
      const was = before && before !== realName ? before : undefined;
      return {
        id, realName, was,
        name: realName ?? `Theme ID ${id}`,
        offOnly: now?.offOnly ?? null,
        on: !!choice && !was,
        isLeaving: !!tile && !choice,
      };
    });
  }

  /** Only what decides whether a theme may be turned on. */
  const themeRules = (config) => ({
    maxPoolTemperature: config.maxPoolTemperature,
    maxSpaTemperature: config.maxSpaTemperature,
    temperatureUnits: config.temperatureUnits,
    notFireEquipmentIds: list(config.notFireEquipmentIds),
  });

  const NOT_IN_FORM = ['disableLogs', 'spilloverIds'];
  /** The form leaves out emptied fields, so name those too. */
  const fromForm = (schema, values) => ({
    ...Object.fromEntries(
      Object.keys(schema.properties)
        .filter((key) => !NOT_IN_FORM.includes(key))
        .map((key) => [key, undefined]),
    ),
    ...values,
  });

  /** Only a new setup starts with the chlorinator off. */
  const newSetup = () => ({
    platform: 'OmniLogicPool',
    name: 'OmniLogic Pool',
    exposeChlorinator: false,
  });

  globalThis.choices = {
    canChoose, canSlide, fromForm, hasShow, hasSlider, isFire, isShown, newSetup,
    removed, setShow, setShown, setSlider, setTheme, showLists, themeRows, themeRules, unavailableShows,
  };
}
