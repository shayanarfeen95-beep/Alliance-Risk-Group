/**
 * Groups of divisions reported together.
 *
 * Westport, December 2026: "Is there a way that we can utilize the category to
 * group different divisions together to get totals for instance combining TP
 * and LITS to get a total process service number". Kept in app_config as
 * DIVISION_GROUPS — [{ "name": "Process Service", "divisions": ["TP", "LITS"] }]
 * — and edited in Admin → Class mapping. Until Westport saves its own, the one
 * group it named is used. A group only adds rows that total its divisions; it
 * never moves money between them.
 */

export interface DivisionGroup {
  name: string;
  divisions: string[];
}

export const DIVISION_GROUPS_KEY = 'DIVISION_GROUPS';

/** The group Westport named when asking for this. */
export const DEFAULT_DIVISION_GROUPS: DivisionGroup[] = [{ name: 'Process Service', divisions: ['TP', 'LITS'] }];

/** Parses the stored value; anything malformed reads as "none saved". */
export function parseDivisionGroups(raw: string | null | undefined): DivisionGroup[] | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return null;
    return value
      .filter((entry): entry is { name: unknown; divisions: unknown } => Boolean(entry) && typeof entry === 'object')
      .map((entry) => ({
        name: String(entry.name ?? '').trim(),
        divisions: Array.isArray(entry.divisions) ? entry.divisions.map(String) : [],
      }))
      .filter((group) => group.name && group.divisions.length);
  } catch {
    return null;
  }
}

/**
 * The groups that apply to the divisions in view: the saved ones (or the
 * default), keeping only divisions that exist, and only groups of two or more.
 */
export function divisionGroups(
  config: { get(key: string): { value: string | null } | undefined },
  divisionCodes: string[],
): DivisionGroup[] {
  const saved = parseDivisionGroups(config.get(DIVISION_GROUPS_KEY)?.value ?? null);
  return (saved ?? DEFAULT_DIVISION_GROUPS)
    .map((group) => ({ ...group, divisions: group.divisions.filter((code) => divisionCodes.includes(code)) }))
    .filter((group) => group.divisions.length >= 2);
}

/** "Process Service (TP + LITS)". */
export function groupLabel(group: DivisionGroup): string {
  return `${group.name} (${group.divisions.join(' + ')})`;
}
