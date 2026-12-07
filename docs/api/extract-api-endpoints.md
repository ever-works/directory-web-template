---
id: extract-api-endpoints
title: Extract API Endpoints
sidebar_label: Extract API
sidebar_position: 61
---

# Extract API Endpoints

The Extract API provides a secure proxy endpoint for extracting item metadata (name, description, categories, etc.) from a given URL. It forwards requests to the Ever Works Platform API for AI-powered content extraction.

**Source:** `template/app/api/extract/route.ts`

---

## Extract Metadata from URL

Extracts item metadata from a given URL by proxying the request to the Platform API.

| Property | Value |
|----------|-------|
| **Method** | `POST` |
| **Path** | `/api/extract` |
| **Auth** | Optional (anonymous calls work; requires `PLATFORM_API_URL` to be configured) |
| **Rate limit** | By default 10 calls per minute per client IP when anonymous, 30 per minute per user when signed in (see [Rate Limit](#rate-limit)) |

### Request Body

```json
{
  "url": "https://example.com/product",
  "existingCategories": ["Productivity", "Developer Tools"]
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `url` | `string` (URI) | Yes | The URL to extract metadata from. Only `http:` and `https:` URLs are accepted |
| `existingCategories` | `string[]` | No | Existing category names to help with AI categorization. At most 200 names, each at most 100 characters |

### Responses

**Status 200** -- Extraction successful.

```json
{
  "success": true,
  "data": {
    "name": "Awesome Product",
    "description": "A great product description extracted from the page.",
    "category": "Productivity",
    "tags": ["automation", "workflow"]
  }
}
```

The shape of `data` depends on the Platform API response -- it typically includes `name`, `description`, and suggested categorization fields.

**Status 200** -- Feature disabled (Platform API not configured).

```json
{
  "success": false,
  "featureDisabled": true,
  "message": "URL extraction feature is not available. This feature requires PLATFORM_API_URL to be configured."
}
```

:::note
When `PLATFORM_API_URL` is not set, the endpoint returns a `200` status with `featureDisabled: true` rather than an error. This allows the frontend to gracefully hide the extraction feature.
:::

**Status 400** -- Invalid request (only when extraction is enabled: with `PLATFORM_API_URL` unset, every POST gets the `200` feature-disabled answer above before the body is read).

```json
{
  "success": false,
  "error": "Invalid URL format"
}
```

When extraction is enabled, a URL with any other scheme (`file:`, `ftp:`, `data:`, ...) is refused with `"error": "URL must use http or https"`, and the Platform API is not called.

**Status 429** -- Rate limit reached. The `Retry-After` header gives the seconds until the window resets, and the Platform API is not called.

```json
{
  "success": false,
  "error": "Too many extraction requests. Please try again later."
}
```

**Status 500** -- Server error during extraction.

```json
{
  "success": false,
  "error": "Internal server error during extraction"
}
```

### Validation

The request body is validated with Zod:

- `url` must be a valid URL string whose scheme is `http:` or `https:`.
- `existingCategories` is an optional array of at most 200 strings, each at most 100 characters.

A request that fails validation gets `400` and does not count against the rate limit.

### Rate Limit

Every call that reaches the Platform API spends the site's Platform API quota (the route sends `PLATFORM_API_SECRET_TOKEN`), so each call that passes validation is counted before the Platform API is called. A call over the limit gets `429` and spends nothing:

| Caller | Key | Default limit |
|--------|-----|---------------|
| Signed in (`auth()` returns a session) | `extract:user:<user id>` | 30 calls per 60 s |
| Anonymous | `extract:ip:<client IP>` | 10 calls per 60 s |

- The client IP is `x-real-ip`, else the first entry of `x-forwarded-for`. Callers that send neither share one bucket.
- Both headers can be sent by the client, so the anonymous limit holds only behind a proxy that sets `x-real-ip` to the address it sees: Vercel, ingress-nginx, and the nginx sample in [SSL & Domains](../deployment/ssl-domains.md) (`proxy_set_header X-Real-IP $remote_addr;`) do. That sample appends to `x-forwarded-for` (`$proxy_add_x_forwarded_for`), so its first entry is whatever the caller sent; the route used to read it first, and a caller who sent a different `x-forwarded-for` on each call got a new anonymous budget each time. A proxy that sets neither header leaves both to the caller. Behind a CDN the proxy does not resolve to the visitor's address, `x-real-ip` is the CDN's address, and the callers it serves share one budget.
- Signing in is not required: the submit form can be filled in before sign-in.
- Over the limit the route answers `429` with a `Retry-After` header in seconds.
- When `PLATFORM_API_URL` is not set, the feature-disabled answer comes first and spends nothing.
- The counter is the in-memory limiter in `lib/utils/rate-limit.ts`, so each server process (replica) counts on its own.

### curl Examples

```bash
# Extract metadata from a URL
curl -s -X POST http://localhost:3000/api/extract \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://github.com/some-project",
    "existingCategories": ["Developer Tools", "Open Source"]
  }'

# Minimal request (URL only)
curl -s -X POST http://localhost:3000/api/extract \
  -H "Content-Type: application/json" \
  -d '{ "url": "https://example.com/product" }'
```

### TypeScript Usage

```typescript
interface ExtractRequest {
  url: string;
  existingCategories?: string[];
}

interface ExtractSuccessResponse {
  success: true;
  data: {
    name: string;
    description: string;
    category?: string;
    tags?: string[];
    [key: string]: unknown;
  };
}

interface ExtractDisabledResponse {
  success: false;
  featureDisabled: true;
  message: string;
}

interface ExtractErrorResponse {
  success: false;
  error: string;
}

type ExtractResponse = ExtractSuccessResponse | ExtractDisabledResponse | ExtractErrorResponse;

async function extractMetadata(
  url: string,
  existingCategories?: string[]
): Promise<ExtractResponse> {
  const res = await fetch('/api/extract', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, existingCategories }),
  });
  return res.json();
}

// Usage
const result = await extractMetadata('https://example.com/tool', ['Productivity']);

if ('featureDisabled' in result && result.featureDisabled) {
  console.log('Extraction feature is not available');
} else if (result.success) {
  console.log('Extracted:', result.data.name, result.data.description);
} else {
  console.error('Extraction failed:', result.error);
}
```

### Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `PLATFORM_API_URL` | No | Base URL of the Ever Works Platform API. If not set, the feature is disabled gracefully. |
| `PLATFORM_API_SECRET_TOKEN` | No | Optional Bearer token for authenticating with the Platform API. |
| `EXTRACT_RATE_LIMIT_ANON` | No | Calls per 60 s per anonymous client IP. Default `10`. |
| `EXTRACT_RATE_LIMIT_AUTH` | No | Calls per 60 s per signed-in user. Default `30`. |

### Implementation Notes

- This endpoint acts as a **secure proxy** -- the Platform API URL and token are never exposed to the client.
- The endpoint strips trailing slashes from `PLATFORM_API_URL` before constructing the extraction URL.
- The Platform API endpoint called is `<PLATFORM_API_URL>/extract-item-details`.
- The `existingCategories` field is forwarded as `existing_data` in the Platform API request body.
- Non-JSON error responses from the Platform API (e.g., HTML error pages) are handled gracefully with a fallback to `statusText`.
