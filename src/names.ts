export interface Named {
  name: string;
  bowName: string;
  /** Already in someone's Home app, so it must not change. */
  fixed: boolean;
}

/**
 * Give new tiles names Siri can tell apart. Only colliding names change: first
 * by adding the pool or spa, then a number.
 */
export function distinctNames(items: Named[]): string[] {
  const key = (s: string) => s.trim().toLowerCase();
  const count = new Map<string, number>();
  for (const { name } of items) count.set(key(name), (count.get(key(name)) ?? 0) + 1);

  const used = new Set(items.filter((i) => i.fixed).map((i) => key(i.name)));
  return items.map(({ name, bowName, fixed }) => {
    if (fixed) return name;
    const collides = count.get(key(name))! > 1;
    const base =
      collides && !key(name).startsWith(key(bowName)) ? `${bowName} ${name}` : name;
    let result = base;
    for (let n = 2; used.has(key(result)); n++) result = `${base} ${n}`;
    used.add(key(result));
    return result;
  });
}
