import { NextResponse } from 'next/server';
import { z } from 'zod';
import { auth } from '@/lib/auth';
import { ratelimit } from '@/lib/utils/rate-limit';

/** Most category names a caller may send as hints, and the longest name (T-3047). */
const MAX_EXISTING_CATEGORIES = 200;
const MAX_CATEGORY_LENGTH = 100;

/**
 * Every call that passes validation makes the platform extract a page with the site's
 * PLATFORM_API_SECRET_TOKEN, so it spends the site owner's platform quota. Calls are counted per
 * user when signed in, else per client IP, in a 60 s window (T-3047).
 */
const RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_ANON_LIMIT = 10;
const DEFAULT_AUTH_LIMIT = 30;

/** Only web pages: no file:, ftp:, data: or other schemes reach the platform fetcher. */
function isHttpUrl(value: string): boolean {
	try {
		const { protocol } = new URL(value);
		return protocol === 'http:' || protocol === 'https:';
	} catch {
		return false;
	}
}

function readLimit(envValue: string | undefined, fallback: number): number {
	const parsed = Number.parseInt(envValue ?? '', 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * `x-real-ip`, else the first `x-forwarded-for` hop; callers that send neither share one bucket.
 *
 * `x-real-ip` comes first because the proxies this template documents set it to the address they
 * see: Vercel, ingress-nginx and the nginx sample in `docs/deployment/ssl-domains.md`
 * (`proxy_set_header X-Real-IP $remote_addr`). That sample appends to `x-forwarded-for`
 * (`$proxy_add_x_forwarded_for`), so its first hop is whatever the caller sent, and a caller who
 * changed it on each call got a new anonymous budget each time (cubic on #1277). Behind a proxy that
 * sets neither header, or with no proxy, both are the caller's to write.
 */
function clientIp(request: Request): string {
	return (
		request.headers.get('x-real-ip')?.trim() ||
		request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
		'unknown'
	);
}

const extractSchema = z.object({
	url: z.string().url('Invalid URL format').refine(isHttpUrl, 'URL must use http or https'),
	existingCategories: z
		.array(
			z
				.string()
				.max(MAX_CATEGORY_LENGTH, `Each existing category must be at most ${MAX_CATEGORY_LENGTH} characters`)
		)
		.max(MAX_EXISTING_CATEGORIES, `existingCategories must have at most ${MAX_EXISTING_CATEGORIES} entries`)
		.optional()
});

/**
 * @swagger
 * /api/extract:
 *   post:
 *     tags: ["Items"]
 *     summary: "Extract item metadata from URL"
 *     description: "Secure proxy route that extracts item metadata (name, description, etc.) from a given URL using the Ever Works Platform API. This endpoint requires PLATFORM_API_URL to be configured. If not configured, returns a graceful response indicating the feature is disabled (featureDisabled: true). Only http and https URLs are accepted. Signing in is optional; calls are rate-limited per user when signed in (30 per minute, EXTRACT_RATE_LIMIT_AUTH) and per client IP otherwise (10 per minute, EXTRACT_RATE_LIMIT_ANON). The client IP is x-real-ip, else the first x-forwarded-for entry, so the anonymous limit holds only behind a proxy that sets x-real-ip to the address it sees (Vercel, ingress-nginx, the nginx sample in the deployment guide); without one, a caller can send a new value on each call. Each server process counts on its own."
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               url:
 *                 type: string
 *                 format: uri
 *                 description: "The URL to extract metadata from (http or https only)"
 *                 example: "https://example.com/product"
 *               existingCategories:
 *                 type: array
 *                 maxItems: 200
 *                 items:
 *                   type: string
 *                   maxLength: 100
 *                 description: "Optional array of existing category names to help with categorization"
 *                 example: ["Productivity", "Developer Tools"]
 *             required: ["url"]
 *     responses:
 *       200:
 *         description: "Response from extraction endpoint - can be success, feature disabled, or error"
 *         content:
 *           application/json:
 *             schema:
 *               oneOf:
 *                 - type: object
 *                   description: "Successfully extracted metadata"
 *                   properties:
 *                     success:
 *                       type: boolean
 *                       example: true
 *                     data:
 *                       type: object
 *                       description: "Extracted item metadata (name, description, etc.)"
 *                       properties:
 *                         name:
 *                           type: string
 *                           example: "Awesome Product"
 *                         description:
 *                           type: string
 *                           example: "A great product description"
 *                 - type: object
 *                   description: "Feature disabled - Platform API not configured"
 *                   properties:
 *                     success:
 *                       type: boolean
 *                       example: false
 *                     featureDisabled:
 *                       type: boolean
 *                       example: true
 *                       description: "Indicates that the extraction feature is not available"
 *                     message:
 *                       type: string
 *                       example: "URL extraction feature is not available. This feature requires PLATFORM_API_URL to be configured."
 *       400:
 *         description: "Bad request - Invalid URL format, a scheme other than http or https, or another validation error"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 error:
 *                   type: string
 *                   example: "Invalid URL format"
 *       429:
 *         description: "Rate limit reached; the Retry-After header gives the seconds to wait"
 *         headers:
 *           Retry-After:
 *             description: "Seconds until the rate-limit window resets"
 *             schema:
 *               type: integer
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 error:
 *                   type: string
 *                   example: "Too many extraction requests. Please try again later."
 *       500:
 *         description: "Internal server error during extraction"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 error:
 *                   type: string
 *                   example: "Internal server error during extraction"
 */
export async function POST(request: Request) {
	try {
		// Check if platform API is configured first. The feature-disabled
		// gate runs BEFORE body parse so a deployment with the feature
		// turned off can answer EVERY POST — even bodyless or malformed
		// ones — with the same 200 feature-disabled envelope.
		const platformApiUrl = process.env.PLATFORM_API_URL;
		const platformApiToken = process.env.PLATFORM_API_SECRET_TOKEN;

		// If not configured, return a graceful response indicating the feature is disabled
		if (!platformApiUrl) {
			return NextResponse.json({
				success: false,
				featureDisabled: true,
				message:
					'URL extraction feature is not available. This feature requires PLATFORM_API_URL to be configured.'
			});
		}

		// Parse body when the feature IS enabled so malformed JSON gets
		// a clean 400 instead of falling into the generic 500 catch.
		let body: unknown = {};
		try {
			body = await request.json();
		} catch {
			return NextResponse.json(
				{ success: false, error: 'Invalid JSON body' },
				{ status: 400 }
			);
		}

		const result = extractSchema.safeParse(body);

		if (!result.success) {
			return NextResponse.json({ success: false, error: result.error.issues[0].message }, { status: 400 });
		}

		const { url, existingCategories } = result.data;

		// Throttle before the platform call. Signing in is optional (the submit form can be filled
		// in before sign-in), so an anonymous caller is counted by IP with a smaller budget.
		const session = await auth().catch(() => null);
		const userId = session?.user?.id;
		const rateLimitKey = userId ? `extract:user:${userId}` : `extract:ip:${clientIp(request)}`;
		const limit = userId
			? readLimit(process.env.EXTRACT_RATE_LIMIT_AUTH, DEFAULT_AUTH_LIMIT)
			: readLimit(process.env.EXTRACT_RATE_LIMIT_ANON, DEFAULT_ANON_LIMIT);
		const rateLimit = await ratelimit(rateLimitKey, limit, RATE_LIMIT_WINDOW_MS);
		if (!rateLimit.success) {
			const retryAfterSeconds = Math.max(1, rateLimit.retryAfter ?? RATE_LIMIT_WINDOW_MS / 1000);
			return NextResponse.json(
				{ success: false, error: 'Too many extraction requests. Please try again later.' },
				{ status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } }
			);
		}

		// Build the extraction endpoint URL
		const extractionEndpoint = `${platformApiUrl.replace(/\/+$/, '')}/extract-item-details`;

		const response = await fetch(extractionEndpoint, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Accept: 'application/json',
				...(platformApiToken ? { Authorization: `Bearer ${platformApiToken}` } : {})
			},
			body: JSON.stringify({
				source_url: url,
				existing_data: existingCategories && existingCategories.length > 0 ? existingCategories : undefined
			})
		});

		if (!response.ok) {
			// Try to parse error response as JSON, fallback to text if it fails
			let errorMessage = 'Failed to extract data from platform API';
			try {
				const errorData = await response.json();
				errorMessage = errorData.message || errorMessage;
			} catch {
				// If response is not JSON (e.g., HTML error page), use status text
				errorMessage = response.statusText || errorMessage;
			}
			return NextResponse.json({ success: false, error: errorMessage }, { status: response.status });
		}

		const data = await response.json();
		return NextResponse.json(data);
	} catch (error) {
		console.error('[ExtractProxy] Error:', error);
		return NextResponse.json({ success: false, error: 'Internal server error during extraction' }, { status: 500 });
	}
}
