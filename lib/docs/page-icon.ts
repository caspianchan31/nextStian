/** Same limits as the `icon` field of `meta.json`. */
export const PAGE_ICON_MAX_LENGTH = 100;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const ICON_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]*$/;

/** A page or folder icon: an emoji (stored as the character itself) or a lucide icon name such as `BookOpen`. */
export function isValidPageIcon(value: string): boolean {
  return value.trim() !== '' && value.length <= PAGE_ICON_MAX_LENGTH && !CONTROL_CHAR_PATTERN.test(value);
}

/** The stored icon when it is valid, otherwise `undefined`. Never throws. */
export function pageIconOf(value: unknown): string | undefined {
  return typeof value === 'string' && isValidPageIcon(value) ? value.trim() : undefined;
}

/** Whether the icon is written as an icon name rather than as an emoji. */
export function isIconName(value: string): boolean {
  return ICON_NAME_PATTERN.test(value);
}
