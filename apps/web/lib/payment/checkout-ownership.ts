/**
 * Whether a provider's checkout belongs to the signed-in user (spec 065). `GET /api/stripe/checkout`
 * and `GET /api/polar/checkout` returned any checkout by its id, customer details included.
 *
 * Both checkouts carry the buyer's id in their metadata, set by the server: `userId`, and on Stripe
 * checkouts created before spec 065 the `id` of the session user spread into the metadata.
 */
export function isOwnCheckout(metadata: unknown, userId: string | undefined): boolean {
	if (!userId || !metadata || typeof metadata !== 'object') {
		return false;
	}
	const { userId: metadataUserId, id: metadataId } = metadata as { userId?: unknown; id?: unknown };
	return metadataUserId === userId || metadataId === userId;
}
