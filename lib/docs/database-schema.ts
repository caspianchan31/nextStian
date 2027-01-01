import { z } from 'zod';

/**
 * Database pages: a page whose frontmatter has `database.properties` is a database, its direct
 * child pages are the rows, and each row keeps its values under `properties` in its own
 * frontmatter. This module holds the checks every writer (web, REST, MCP) shares. It has no
 * server imports so the table editor can reuse the same rules.
 */

export const DATABASE_PROPERTY_TYPES = [
  'text',
  'number',
  'select',
  'multi_select',
  'date',
  'checkbox',
  'url',
] as const;
export type DatabasePropertyType = (typeof DATABASE_PROPERTY_TYPES)[number];

export const MAX_DATABASE_PROPERTIES = 50;
export const MAX_SELECT_OPTIONS = 100;
export const MAX_MULTI_SELECT_VALUES = 100;
export const MAX_TEXT_VALUE_LENGTH = 2000;
export const MAX_DATABASE_ROWS = 500;
export const MAX_DATABASE_VIEWS = 20;
export const MAX_VIEW_FILTERS = 10;
export const MAX_VIEW_SORTS = 3;

/** Built-in columns every database has. Property keys may not reuse them. */
export const TITLE_COLUMN = 'title';
export const UPDATED_COLUMN = 'updated_at';
const BUILT_IN_COLUMNS = new Set([TITLE_COLUMN, UPDATED_COLUMN]);

export const PROPERTY_KEY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const TEXT_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const label = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !CONTROL_CHARS.test(value), { message: 'must not contain control characters' });

export const DatabasePropertySchema = z
  .object({
    key: z
      .string()
      .regex(PROPERTY_KEY_PATTERN, 'must start with a-z and use only a-z, 0-9 and _ (at most 40)')
      .refine((key) => !BUILT_IN_COLUMNS.has(key), { message: 'is a built-in column name' }),
    name: label(60),
    type: z.enum(DATABASE_PROPERTY_TYPES),
    options: z.array(label(60)).max(MAX_SELECT_OPTIONS).optional(),
  })
  .strict()
  .superRefine((property, context) => {
    const hasOptions = property.type === 'select' || property.type === 'multi_select';
    if (!hasOptions && property.options !== undefined) {
      context.addIssue({ code: 'custom', path: ['options'], message: 'only select and multi_select have options' });
    }
    if (property.options && new Set(property.options).size !== property.options.length) {
      context.addIssue({ code: 'custom', path: ['options'], message: 'must not repeat an option' });
    }
  });

export type DatabaseProperty = z.infer<typeof DatabasePropertySchema>;

export const DatabaseDefinitionSchema = z
  .object({
    properties: z.array(DatabasePropertySchema).max(MAX_DATABASE_PROPERTIES),
  })
  .strict()
  .superRefine((definition, context) => {
    const seen = new Set<string>();
    definition.properties.forEach((property, index) => {
      if (seen.has(property.key)) {
        context.addIssue({ code: 'custom', path: ['properties', index, 'key'], message: `"${property.key}" is used twice` });
      }
      seen.add(property.key);
    });
  });

export type DatabaseDefinition = z.infer<typeof DatabaseDefinitionSchema>;

function describeIssue(prefix: string, error: z.ZodError): string {
  const issue = error.issues[0];
  const where = issue?.path?.length ? `${prefix}.${issue.path.join('.')}` : prefix;
  return `${where} ${issue?.message ?? 'is invalid'}`;
}

/** Throws with a readable message when `raw` is not a valid `database` frontmatter value. */
export function parseDatabaseDefinition(raw: unknown): DatabaseDefinition {
  const parsed = DatabaseDefinitionSchema.safeParse(raw);
  if (!parsed.success) throw new Error(describeIssue('database', parsed.error));
  return parsed.data;
}

/** The definition stored on a page, or `null` when the page is not a database or the value is broken. */
export function readDatabaseDefinition(frontmatter: Record<string, unknown> | null | undefined): DatabaseDefinition | null {
  if (!frontmatter || frontmatter.database === undefined) return null;
  const parsed = DatabaseDefinitionSchema.safeParse(frontmatter.database);
  return parsed.success ? parsed.data : null;
}

export type PropertyValue = string | number | boolean | string[];

/** Shape check for `properties` on any page, database row or not. Returns an error message. */
export function checkPropertiesShape(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return 'Frontmatter "properties" must be a mapping';
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_DATABASE_PROPERTIES) {
    return `Frontmatter "properties" may hold at most ${MAX_DATABASE_PROPERTIES} values`;
  }
  for (const [key, value] of entries) {
    if (!PROPERTY_KEY_PATTERN.test(key)) return `Frontmatter "properties.${key}" is not a valid property key`;
    const ok =
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value)) ||
      (Array.isArray(value) && value.length <= MAX_MULTI_SELECT_VALUES && value.every((item) => typeof item === 'string'));
    if (!ok) return `Frontmatter "properties.${key}" must be text, a number, true/false, or a list of text`;
  }
  return null;
}

function isValidDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isHttpUrl(value: string): boolean {
  if (/\s/.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.length > 0;
  } catch {
    return false;
  }
}

/** Why `value` does not fit `property`, or `null` when it does. `null` values mean "cleared" and always fit. */
export function propertyValueError(property: DatabaseProperty, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const name = `"${property.key}"`;
  switch (property.type) {
    case 'text':
      if (typeof value !== 'string') return `${name} must be text`;
      if (value.length > MAX_TEXT_VALUE_LENGTH) return `${name} must be at most ${MAX_TEXT_VALUE_LENGTH} characters`;
      if (TEXT_CONTROL_CHARS.test(value)) return `${name} must not contain control characters`;
      return null;
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? null : `${name} must be a number`;
    case 'checkbox':
      return typeof value === 'boolean' ? null : `${name} must be true or false`;
    case 'date':
      return typeof value === 'string' && isValidDate(value) ? null : `${name} must be a date like 2027-01-31`;
    case 'url':
      if (typeof value !== 'string' || value.length > MAX_TEXT_VALUE_LENGTH || !isHttpUrl(value)) {
        return `${name} must be an http(s) link`;
      }
      return null;
    case 'select':
      if (typeof value !== 'string' || !(property.options ?? []).includes(value)) {
        return `${name} must be one of its options`;
      }
      return null;
    case 'multi_select': {
      const options = property.options ?? [];
      if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && options.includes(item))) {
        return `${name} must be a list of its options`;
      }
      if (new Set(value).size !== value.length) return `${name} must not repeat an option`;
      return null;
    }
  }
}

/** Keys whose value differs between two `properties` mappings. */
export function changedPropertyKeys(before: unknown, after: unknown): string[] {
  const left = before && typeof before === 'object' && !Array.isArray(before) ? (before as Record<string, unknown>) : {};
  const right = after && typeof after === 'object' && !Array.isArray(after) ? (after as Record<string, unknown>) : {};
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].filter((key) => JSON.stringify(left[key] ?? null) !== JSON.stringify(right[key] ?? null));
}

/**
 * Checks only the values that changed, so a value an old definition allowed does not block an
 * unrelated edit. Unknown keys are rejected when set, allowed when removed.
 */
export function rowPropertiesError(definition: DatabaseDefinition, before: unknown, after: unknown): string | null {
  const byKey = new Map(definition.properties.map((property) => [property.key, property]));
  const values = after && typeof after === 'object' && !Array.isArray(after) ? (after as Record<string, unknown>) : {};
  for (const key of changedPropertyKeys(before, after)) {
    const value = values[key];
    if (value === undefined || value === null) continue;
    const property = byKey.get(key);
    if (!property) return `"${key}" is not a property of this database`;
    const error = propertyValueError(property, value);
    if (error) return error;
  }
  return null;
}

/* ---------------------------------------------------------------- views */

export const VIEW_TYPES = ['table', 'board', 'calendar'] as const;
export type ViewType = (typeof VIEW_TYPES)[number];

export const FILTER_OPERATORS = ['eq', 'neq', 'contains', 'not_contains', 'empty', 'not_empty', 'gt', 'lt'] as const;
export type FilterOperator = (typeof FILTER_OPERATORS)[number];

const columnId = z.string().min(1).max(40);

export const ViewFilterSchema = z
  .object({
    property: columnId,
    op: z.enum(FILTER_OPERATORS),
    value: z
      .union([
        z
          .string()
          .max(200)
          .refine((value) => !CONTROL_CHARS.test(value), { message: 'must not contain control characters' }),
        z.number().finite(),
        z.boolean(),
      ])
      .optional(),
  })
  .strict();

export const ViewSortSchema = z.object({ property: columnId, direction: z.enum(['asc', 'desc']) }).strict();

export const ViewConfigSchema = z
  .object({
    /** Visible columns in order. Missing means every column in definition order. */
    columns: z.array(columnId).max(MAX_DATABASE_PROPERTIES + 2).optional(),
    sort: z.array(ViewSortSchema).max(MAX_VIEW_SORTS).optional(),
    filters: z.array(ViewFilterSchema).max(MAX_VIEW_FILTERS).optional(),
    /** Board views: the select property whose options are the columns. */
    groupBy: columnId.optional(),
    /** Calendar views: the date property that places a row on a day. */
    dateProperty: columnId.optional(),
  })
  .strict();

export type ViewConfig = z.infer<typeof ViewConfigSchema>;
export type ViewFilter = z.infer<typeof ViewFilterSchema>;
export type ViewSort = z.infer<typeof ViewSortSchema>;

export const ViewNameSchema = label(60);

/** Throws with a readable message when `raw` is not a valid view configuration. */
export function parseViewConfig(raw: unknown): ViewConfig {
  const parsed = ViewConfigSchema.safeParse(raw ?? {});
  if (!parsed.success) throw new Error(describeIssue('config', parsed.error));
  return parsed.data;
}

/** A stored configuration, minus anything that no longer parses. Never throws. */
export function readViewConfig(raw: unknown): ViewConfig {
  const parsed = ViewConfigSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : {};
}

/** The select property a board groups by: the configured one, else the first select property. */
export function boardGroupProperty(definition: { properties: DatabaseProperty[] }, config: ViewConfig): DatabaseProperty | null {
  const selects = definition.properties.filter((property) => property.type === 'select');
  return selects.find((property) => property.key === config.groupBy) ?? selects[0] ?? null;
}

/** The date property a calendar places rows by: the configured one, else the first date property. */
export function calendarDateProperty(definition: { properties: DatabaseProperty[] }, config: ViewConfig): DatabaseProperty | null {
  const dates = definition.properties.filter((property) => property.type === 'date');
  return dates.find((property) => property.key === config.dateProperty) ?? dates[0] ?? null;
}

/** Fractional order keys compare by code unit, not by locale. */
export function compareOrderKeys(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export interface QueryRow {
  id: string;
  title: string;
  updatedAt: string;
  properties: Record<string, unknown>;
}

type ColumnKind = DatabasePropertyType | 'title' | 'updated_at';

function columnKind(definition: DatabaseDefinition, column: string): ColumnKind | null {
  if (column === TITLE_COLUMN) return 'title';
  if (column === UPDATED_COLUMN) return 'updated_at';
  return definition.properties.find((property) => property.key === column)?.type ?? null;
}

function cellValue(row: QueryRow, column: string): unknown {
  if (column === TITLE_COLUMN) return row.title;
  if (column === UPDATED_COLUMN) return row.updatedAt;
  return row.properties[column];
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
}

const lower = (value: unknown) => String(value).toLocaleLowerCase();

function matches(definition: DatabaseDefinition, row: QueryRow, filter: ViewFilter): boolean {
  const kind = columnKind(definition, filter.property);
  if (!kind) return true;
  const value = cellValue(row, filter.property);
  const target = filter.value;
  switch (filter.op) {
    case 'empty':
      return kind === 'checkbox' ? value !== true : isEmpty(value);
    case 'not_empty':
      return kind === 'checkbox' ? value === true : !isEmpty(value);
    case 'eq':
    case 'neq': {
      let equal: boolean;
      if (target === undefined) return true;
      if (kind === 'checkbox') equal = (value === true) === (target === true);
      else if (Array.isArray(value)) equal = value.some((item) => lower(item) === lower(target));
      else if (kind === 'number') equal = typeof value === 'number' && value === Number(target);
      else equal = !isEmpty(value) && lower(value) === lower(target);
      return filter.op === 'eq' ? equal : !equal;
    }
    case 'contains':
    case 'not_contains': {
      if (target === undefined || target === '') return true;
      const needle = lower(target);
      const found = Array.isArray(value)
        ? value.some((item) => lower(item).includes(needle))
        : !isEmpty(value) && lower(value).includes(needle);
      return filter.op === 'contains' ? found : !found;
    }
    case 'gt':
    case 'lt': {
      if (target === undefined || isEmpty(value)) return false;
      if (kind === 'number') {
        if (typeof value !== 'number') return false;
        return filter.op === 'gt' ? value > Number(target) : value < Number(target);
      }
      const left = String(value);
      const right = String(target);
      return filter.op === 'gt' ? left > right : left < right;
    }
  }
}

function compareValues(kind: ColumnKind, left: unknown, right: unknown): number {
  if (kind === 'number') return (left as number) - (right as number);
  if (kind === 'checkbox') return Number(left === true) - Number(right === true);
  const a = Array.isArray(left) ? left.join(', ') : String(left);
  const b = Array.isArray(right) ? right.join(', ') : String(right);
  return a.localeCompare(b, 'zh-CN', { numeric: true });
}

/** Applies a view's filters and sorts. Callers pass only rows the reader may see. */
export function applyView<Row extends QueryRow>(definition: DatabaseDefinition, rows: Row[], config: ViewConfig): Row[] {
  const filtered = rows.filter((row) => (config.filters ?? []).every((filter) => matches(definition, row, filter)));
  const sorts = (config.sort ?? []).filter((sort) => columnKind(definition, sort.property));
  return filtered.sort((left, right) => {
    for (const sort of sorts) {
      const kind = columnKind(definition, sort.property)!;
      const a = cellValue(left, sort.property);
      const b = cellValue(right, sort.property);
      const aEmpty = kind === 'checkbox' ? false : isEmpty(a);
      const bEmpty = kind === 'checkbox' ? false : isEmpty(b);
      if (aEmpty !== bEmpty) return aEmpty ? 1 : -1;
      if (aEmpty) continue;
      const order = compareValues(kind, a, b);
      if (order !== 0 && !Number.isNaN(order)) return sort.direction === 'asc' ? order : -order;
    }
    return left.title.localeCompare(right.title, 'zh-CN', { numeric: true }) || left.id.localeCompare(right.id);
  });
}
