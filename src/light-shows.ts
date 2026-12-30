/**
 * Light shows by light model. The number sent to the controller means a
 * different show on each model (5 is Emerald on a UCL but Cloud White on a
 * 4.0), so a show must always be looked up for the light it is sent to.
 * Source: python-omnilogic-local, omnitypes.py.
 */
export interface LightShow {
  id: number;
  name: string;
}

const COLORLOGIC_2_5_AND_4_0 = [
  'Voodoo Lounge', 'Deep Blue Sea', 'Afternoon Sky', 'Emerald', 'Sangria',
  'Cloud White', 'Twilight', 'Tranquility', 'Gemstone', 'USA', 'Mardi Gras',
  'Cool Cabaret',
];
const COLORLOGIC_UCL = [
  'Voodoo Lounge', 'Deep Blue Sea', 'Royal Blue', 'Afternoon Sky',
  'Aqua Green', 'Emerald', 'Cloud White', 'Warm Red', 'Flamingo',
  'Vivid Violet', 'Sangria', 'Twilight', 'Tranquility', 'Gemstone', 'USA',
  'Mardi Gras', 'Cool Cabaret',
];
const COLORLOGIC_UCL_V2 = [
  ...COLORLOGIC_UCL,
  'Yellow', 'Orange', 'Gold', 'Mint', 'Teal', 'Burnt Orange', 'Pure White',
  'Crisp White', 'Warm White', 'Bright Yellow',
];
const PENTAIR = [
  'SAm', 'Party', 'Romance', 'Caribbean', 'American', 'California Sunset',
  'Royal', 'Blue', 'Green', 'Red', 'White', 'Magenta',
];
const ZODIAC = [
  'Alpine White', 'Sky Blue', 'Cobalt Blue', 'Caribbean Blue',
  'Spring Green', 'Emerald Green', 'Emerald Rose', 'Magenta', 'Violet',
  'Slow Color Splash', 'Fast Color Splash', 'America the Beautiful',
  'Fat Tuesday', 'Disco Tech',
];

/** Every show the light can play; empty when the model is not known. */
export function showsForLight(type: string | undefined, v2: boolean): LightShow[] {
  return namesFor(type, v2).map((name, id) => ({ id, name }));
}

function namesFor(type: string | undefined, v2: boolean): string[] {
  switch (type) {
    case 'COLOR_LOGIC_2_5':
    case 'COLOR_LOGIC_4_0':
      return COLORLOGIC_2_5_AND_4_0;
    case 'COLOR_LOGIC_UCL':
      return v2 ? COLORLOGIC_UCL_V2 : COLORLOGIC_UCL;
    case 'CL_P_COLOR':
      return PENTAIR;
    case 'CL_Z_COLOR':
      return ZODIAC;
    default:
      return [];
  }
}

/** Every show name on any model, for the settings screen. */
export const ALL_SHOW_NAMES = [
  ...new Set([...COLORLOGIC_UCL_V2, ...PENTAIR, ...ZODIAC]),
];
