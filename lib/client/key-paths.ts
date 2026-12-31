/** Keeps the key form's path prefix field in step with its space selection. */

const parse = (field: string) =>
  field
    .split(/[\n,，]/)
    .map((item) => item.trim())
    .filter(Boolean);

const normalize = (entry: string) =>
  entry
    .replace(/\/?\*+$/, '')
    .replace(/^\/+|\/+$/g, '')
    .replace(/^content\/docs(\/|$)/, '');

const headOf = (entry: string) => normalize(entry).split('/')[0].toLowerCase();

const isEverything = (entry: string) => normalize(entry) === '';

/** With one space, an entry may omit its slug. Spell it out so it keeps its meaning beside others. */
const qualify = (entry: string, slug: string) =>
  isEverything(entry) || headOf(entry) === slug ? entry : `${slug}/${entry.replace(/^\/+/, '')}`;

/** The field's value when editing a saved key, as listed by the keys API. */
export function editablePathPrefixes(pathPrefixes: readonly string[], spaceSlugs: readonly string[]): string {
  const everything =
    pathPrefixes.some(isEverything) ||
    (spaceSlugs.length > 0 &&
      pathPrefixes.every((entry) => spaceSlugs.includes(entry)) &&
      spaceSlugs.every((slug) => pathPrefixes.includes(slug)));
  if (everything) return '*';
  const entries = spaceSlugs.length === 1 ? pathPrefixes.map((entry) => qualify(entry, spaceSlugs[0])) : pathPrefixes;
  return entries.map((entry) => `${entry}/*`).join(', ');
}

/** A newly checked space starts with all of its paths; an unchecked one takes its entries with it. */
export function toggleSpacePrefixes(
  field: string,
  previousSlugs: readonly string[],
  slug: string,
  checked: boolean,
): string {
  const entries = parse(field);
  if (entries.length === 0 || entries.some(isEverything)) return field;
  if (!checked) return entries.filter((entry) => headOf(entry) !== slug).join(', ');
  const next =
    previousSlugs.length === 1
      ? entries.map((entry) => (headOf(entry) === slug ? entry : qualify(entry, previousSlugs[0])))
      : entries;
  return (next.some((entry) => headOf(entry) === slug) ? next : [...next, `${slug}/*`]).join(', ');
}

/** Selected spaces in which the key could not reach any page. */
export function spacesWithoutPaths(field: string, spaceSlugs: readonly string[]): string[] {
  const entries = parse(field);
  if (spaceSlugs.length < 2 || entries.some(isEverything)) return [];
  return spaceSlugs.filter((slug) => !entries.some((entry) => headOf(entry) === slug));
}
