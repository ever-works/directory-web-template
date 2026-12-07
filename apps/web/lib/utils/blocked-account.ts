import { NextResponse } from 'next/server';
import { getClientProfileByUserId } from '@/lib/db/queries';
import { getDatabaseUrl } from '@/lib/db/config';
import { getBlockReasonMessage, isUserBlocked } from '@/lib/db/queries/moderation.queries';

/**
 * Suspending or banning a user (`suspendUser` / `banUser`) only sets `clientProfiles.status`:
 * the user's session stays valid. So every route that lets a user write content checks the
 * status itself, right after the auth check, and refuses a blocked account before any write
 * (T-3048). Removing one's own content (DELETE) stays allowed.
 */

/**
 * The 403 answer for a suspended or banned client profile, or `null` when the profile may write
 * (active, or no profile at all). Use it when the route has already loaded the profile.
 */
export function blockedProfileResponse(profile: { status: string | null } | null | undefined): NextResponse | null {
	if (!profile || !isUserBlocked(profile.status)) return null;
	return NextResponse.json({ success: false, error: getBlockReasonMessage(profile.status) }, { status: 403 });
}

/**
 * Loads the user's client profile and answers as {@link blockedProfileResponse}: a 403
 * `NextResponse` when the account is suspended or banned, else `null`.
 *
 * Without a database (`DATABASE_URL` unset) there are no client profiles, so nobody can be
 * suspended or banned: it answers `null` without a query, and the Git-backed item routes keep
 * working as they did.
 */
export async function blockedAccountResponse(userId: string): Promise<NextResponse | null> {
	if (!getDatabaseUrl()) return null;
	return blockedProfileResponse(await getClientProfileByUserId(userId));
}
