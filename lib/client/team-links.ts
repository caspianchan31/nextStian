export const TEAM_HREF = '/team';

/** Section names old links used for the team block that lived on `/keys`. */
const LEGACY_TEAM_SECTIONS = new Set(['team', 'members', 'member', 'invitations', 'invitation', 'invites', 'invite', 'roles']);

const isTeamSection = (value: string | null | undefined) =>
  Boolean(value && LEGACY_TEAM_SECTIONS.has(value.trim().toLowerCase()));

/** True when a `/keys` link pointed at the team block, by `#members`-style anchor or `?tab=` / `?section=`. */
export function isLegacyTeamLink({
  hash,
  tab,
  section,
}: {
  hash?: string | null;
  tab?: string | null;
  section?: string | null;
}): boolean {
  return isTeamSection(hash?.replace(/^#/, '')) || isTeamSection(tab) || isTeamSection(section);
}
