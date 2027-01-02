/** Anchor of the import and export block in space settings. */
export const IMPORT_EXPORT_ANCHOR = 'import-export';

/** The import and export block of one space's settings. */
export const importExportHref = (spaceSlug: string) =>
  `/spaces/${encodeURIComponent(spaceSlug)}#${IMPORT_EXPORT_ANCHOR}`;

/** Section names old links used for the import and export block that lived on `/keys`. */
const LEGACY_IMPORT_EXPORT_SECTIONS = new Set([
  IMPORT_EXPORT_ANCHOR,
  'import',
  'export',
  'importexport',
  'import_export',
  'migrate',
  'migration',
  'archive',
]);

const isImportExportSection = (value: string | null | undefined) =>
  Boolean(value && LEGACY_IMPORT_EXPORT_SECTIONS.has(value.trim().toLowerCase()));

/** True when a `/keys` link pointed at the import and export block, by `#import`-style anchor or `?tab=` / `?section=`. */
export function isLegacyImportExportLink({
  hash,
  tab,
  section,
}: {
  hash?: string | null;
  tab?: string | null;
  section?: string | null;
}): boolean {
  return isImportExportSection(hash?.replace(/^#/, '')) || isImportExportSection(tab) || isImportExportSection(section);
}
