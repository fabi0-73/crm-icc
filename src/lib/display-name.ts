/**
 * The name to show someone by in chats, calls and pickers: their public
 * name when they have set one (assistants and agents only), otherwise their
 * account name. Admin screens (Users, Agents, Audit) keep using full_name,
 * so the people who manage accounts always see who is really who.
 *
 * Agents are a special case: their account name was often stored as
 * "<First> <Last> Group" (same as the workspace title). In chat they must
 * show as first + last only, so they stay distinct from the group name.
 */

/** First + last from a full name; strips a trailing " Group". */
export function agentPersonName(fullName: string): string {
  const trimmed = fullName.trim().replace(/\s+Group$/i, "").trim();
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0]} ${parts[parts.length - 1]}`;
  return parts[0] || fullName.trim();
}

export function publicDisplayName(person: {
  full_name: string;
  public_name?: string | null;
  room_alias?: string | null;
  role?: string | null;
}): string {
  if (person.role === "agent") {
    return agentPersonName(person.full_name);
  }
  return person.room_alias?.trim() || person.public_name?.trim() || person.full_name;
}

/** Case-insensitive match on either name — what a people search should hit. */
export function matchesName(
  person: { full_name: string; public_name?: string | null },
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    person.full_name.toLowerCase().includes(q) ||
    Boolean(person.public_name?.toLowerCase().includes(q)) ||
    agentPersonName(person.full_name).toLowerCase().includes(q)
  );
}
