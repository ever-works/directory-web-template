/** Public, operator-pinned origins. Neither origin comes from content or a request header. */
export interface PublicPins {
	service: string;
	origin: string;
}

export interface PublicSource {
	slug: string;
	title: string;
	description: string;
	path: string;
	digest: string;
}

export interface PublicManifest {
	work_si_release: string;
	origin: string;
	sources: PublicSource[];
}

function trustedOrigin(value?: string): string {
	if (value) {
		const url = new URL(value);
		if (
			url.origin === value &&
			(url.protocol === 'https:' ||
				(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
		)
			return value;
	}
	throw new Error('Invalid public directory origin');
}

/** Setting either variable selects hosted discovery. A partial configuration must never publish local records. */
export function releaseSettings(service?: string, origin?: string): PublicPins | undefined {
	if (!service && !origin) return;
	return { service: trustedOrigin(service), origin: trustedOrigin(origin) };
}

function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown, limit: number): value is string {
	return typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
}

/** Project only the fields of the public manifest, including when a service sends extra metadata. */
export function readManifest(value: unknown, origin: string): PublicManifest {
	if (
		!object(value) ||
		value['origin'] !== origin ||
		!text(value['work_si_release'], 36) ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value['work_si_release']) ||
		!Array.isArray(value['sources']) ||
		value['sources'].length > 2000
	)
		throw new Error('Invalid directory release');
	const seen = new Set<string>();
	const sources = value['sources'].map((source: unknown) => {
		if (
			!object(source) ||
			!text(source['slug'], 120) ||
			!/^[a-zA-Z0-9_-]+$/.test(source['slug']) ||
			seen.has(source['slug']) ||
			source['path'] !== '/item/' + source['slug'] ||
			!text(source['title'], 160) ||
			typeof source['description'] !== 'string' ||
			source['description'].length > 1203 ||
			!text(source['digest'], 64) ||
			!/^[a-f0-9]{64}$/.test(source['digest'])
		)
			throw new Error('Invalid directory source');
		seen.add(source['slug']);
		return {
			slug: source['slug'],
			title: source['title'],
			description: source['description'],
			digest: source['digest'],
			path: source['path']
		};
	});
	return { work_si_release: value['work_si_release'], origin, sources };
}

const anonymous = {
	credentials: 'omit',
	cache: 'no-store',
	referrerPolicy: 'no-referrer',
	redirect: 'error'
} as const;

// Work SI hashes these public fields in this order. The pinned service authenticates the release.
async function verifySource({ slug, title, description, digest }: PublicSource) {
	const bytes = new TextEncoder().encode(JSON.stringify({ slug, title, description }));
	const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
	const actual = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
	if (actual !== digest) throw new Error('Invalid directory source digest');
}

/** Browsers supply Origin themselves. Servers use the independently configured directory origin. */
export async function fetchManifest(pins: PublicPins, signal?: AbortSignal): Promise<PublicManifest> {
	const browser = typeof window !== 'undefined';
	if (browser && window.location.origin !== pins.origin) throw new Error('Directory origin mismatch');
	const timeout = AbortSignal.timeout(6000);
	const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
	const requestId = crypto.randomUUID();
	const response = await fetch(pins.service + '/api/work-si/manifest?request_id=' + requestId, {
		...anonymous,
		headers: browser ? { Accept: 'application/json' } : { Accept: 'application/json', Origin: pins.origin },
		signal: deadline
	});
	if (!response.ok) throw new Error('Directory release unavailable');
	const body: unknown = await response.json();
	if (!object(body) || body['request_id'] !== requestId) throw new Error('Directory release unavailable');
	const manifest = readManifest(body, pins.origin);
	// Keep verification bounded even at the 2,000-source limit.
	const batch = 32;
	for (let start = 0; start < manifest.sources.length; start += batch) {
		deadline.throwIfAborted();
		await Promise.all(manifest.sources.slice(start, start + batch).map(verifySource));
	}
	deadline.throwIfAborted();
	return manifest;
}

type PublicCanvas =
	| { type: 'page'; path: string }
	| { type: 'list'; title: string; items: { title: string; description: string; path: string }[] };

function citedCanvas(value: unknown, sources: PublicSource[]): PublicCanvas | undefined {
	if (!object(value)) return;
	if (value['type'] === 'page') {
		const source = sources.find((row) => row.path === value['path']);
		if (source) return { type: 'page', path: source.path };
	}
	if (value['type'] !== 'list' || !Array.isArray(value['items'])) return;
	const items = value['items'].slice(0, 20).flatMap((card: unknown) => {
		const row = object(card) && sources.find((item) => item.path === card['path']);
		return row ? [{ title: row.title, description: row.description, path: row.path }] : [];
	});
	if (items.length) return { type: 'list', title: 'Directory matches', items };
}

// UTF-16 offsets may bracket a supplementary character but never split its pair.
function boundary(value: unknown, description: string): value is number {
	return (
		typeof value === 'number' &&
		Number.isSafeInteger(value) &&
		value >= 0 &&
		value <= description.length &&
		(description.codePointAt(value - 1) ?? 0) <= 0xffff
	);
}

function descriptionSpan(value: unknown, description: string) {
	if (value === undefined) return;
	if (!object(value)) throw new Error('Invalid citation span');
	const { field, start, end } = value;
	if (field !== 'description' || !boundary(start, description) || !boundary(end, description) || start >= end)
		throw new Error('Invalid citation span');
	return { field: 'description' as const, start, end };
}

function readCitation(claim: unknown, manifest: PublicManifest) {
	if (!object(claim)) throw new Error('Unknown directory citation');
	const row = manifest.sources.find(
		(item) => item.slug === claim['source'] && item.digest === claim['digest'] && item.path === claim['path']
	);
	if (!row) throw new Error('Unknown directory citation');
	const span = descriptionSpan(claim['span'], row.description);
	const citation = { source: row.slug, path: row.path, digest: row.digest, ...(span && { span }) };
	return { row, citation };
}

/** A response can select cited records. Only the manifest supplies labels, previews and local paths. */
export function readHostedReply(value: unknown, manifest: PublicManifest) {
	if (
		!object(value) ||
		!text(value['answer'], 32000) ||
		value['work_si_release'] !== manifest.work_si_release ||
		!Array.isArray(value['claims']) ||
		value['claims'].length > 20 ||
		(value['claims'].length === 0 &&
			value['answer'] !== 'The published directory does not have enough evidence to answer this question.')
	)
		throw new Error('Invalid release answer');
	const citations = value['claims'].map((claim: unknown) => readCitation(claim, manifest));
	const sources = citations.map(({ row }) => row);
	if (new Set(sources).size !== sources.length) throw new Error('Duplicate citation');
	const canvas = citedCanvas(value['canvas'], sources);
	return {
		answer: value['answer'],
		work_si_release: manifest.work_si_release,
		claims: citations.map(({ citation }) => citation),
		sources: sources.map(({ slug, title }) => ({ slug, title })),
		...(text(value['cursor'], 4096) && { cursor: value['cursor'] }),
		...(canvas && { canvas })
	};
}

/** Recheck after the request so an in-flight reply cannot restore a retired directory. */
export async function askHosted(
	pins: PublicPins,
	question: string,
	locale: string,
	previous: { work_si_release?: string | undefined; cursor?: string | undefined } | undefined,
	invalidate: () => void,
	signal?: AbortSignal
) {
	try {
		const before = await fetchManifest(pins, signal);
		const resume = previous?.work_si_release === before.work_si_release;
		if (previous?.work_si_release && !resume) invalidate();
		const response = await fetch(pins.service + '/api/work-si/ask', {
			...anonymous,
			method: 'POST',
			headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
			body: JSON.stringify({ question, locale, cursor: resume ? previous?.cursor : undefined }),
			...(signal && { signal })
		});
		if (!response.ok) throw new Error('Chat request failed');
		const reply: unknown = await response.json();
		const after = await fetchManifest(pins, signal);
		signal?.throwIfAborted();
		if (before.work_si_release !== after.work_si_release) throw new Error('Directory changed');
		return readHostedReply(reply, after);
	} catch (error) {
		invalidate();
		throw error;
	}
}
