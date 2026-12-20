---
id: engagement-endpoints
title: "Engagement API Endpoints"
sidebar_label: "Engagement"
sidebar_position: 12
---

# Engagement API Endpoints

The Engagement API provides endpoints for retrieving engagement metrics (views, votes, ratings, favorites, comments) and computing popularity scores for items. These endpoints power the sorting, ranking, and analytics features of the template.

**Source files:**
- `template/app/api/items/engagement/route.ts`
- `template/app/api/items/popularity-scores/route.ts`

## Endpoint Summary

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/items/engagement` | None | Fetch engagement metrics for multiple items |
| GET | `/api/items/popularity-scores` | None | Get items sorted by computed popularity score |

Both endpoints use `dynamic = 'force-dynamic'` to ensure fresh data on every request.

---

## GET `/api/items/engagement`

Fetches engagement metrics for multiple items identified by their slugs. Returns a map of slug to metrics.

### Query Parameters

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `slugs` | string | **Yes** | -- | Comma-separated list of item slugs |

### Constraints

- The `slugs` parameter is **required**. Omitting it returns a 400 error.
- Maximum of **200 slugs** per request. Exceeding this limit returns a 400 error.

### How It Works

```ts
const slugsParam = searchParams.get('slugs');
const slugs = slugsParam
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

if (slugs.length > 200) {
  return NextResponse.json(
    { error: 'Too many slugs. Maximum 200 allowed per request.' },
    { status: 400 }
  );
}

const metricsMap = await getEngagementMetricsPerItem(slugs);
```

### Response Shape

#### 200 -- Metrics Retrieved

```json
{
  "metrics": {
    "awesome-tool": {
      "views": 1250,
      "votes": 45,
      "avgRating": 4.2,
      "favorites": 89,
      "comments": 12
    },
    "another-item": {
      "views": 320,
      "votes": 8,
      "avgRating": 3.7,
      "favorites": 15,
      "comments": 3
    }
  }
}
```

#### 200 -- Empty (no slugs provided after parsing)

```json
{
  "metrics": {}
}
```

#### 400 -- Missing Slugs

```json
{
  "error": "Missing required parameter: slugs"
}
```

#### 400 -- Too Many Slugs

```json
{
  "error": "Too many slugs. Maximum 200 allowed per request."
}
```

#### 500 -- Server Error

```json
{
  "error": "Failed to fetch engagement metrics"
}
```

### Usage Example

```ts
const slugs = ['tool-a', 'tool-b', 'tool-c'].join(',');
const res = await fetch(`/api/items/engagement?slugs=${slugs}`);
const { metrics } = await res.json();

// Access individual item metrics
const toolAViews = metrics['tool-a']?.views ?? 0;
```

---

## GET `/api/items/popularity-scores`

A debug/analytics endpoint that returns the items in the order of the listing's "Popularity" sort, with what decides each place.

### Query Parameters

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `limit` | integer | No | `20` | Number of items to return (max 100) |
| `locale` | string | No | `"en"` | Locale for fetching item data. A value outside the supported locales (`LOCALES` in `lib/i18n/locales.ts`) reads `en` |

### The order

The order is the listing's "Popularity" order: featured items first, by the admin's "Display Order", then each item by its place by date and its place by activity. See [Popularity Order](../features/popularity-order.md).

### Response Shape

#### 200 -- Scores Retrieved

```json
{
  "totalItems": 150,
  "showing": 20,
  "items": [
    {
      "rank": 1,
      "name": "Top Rated Tool",
      "slug": "top-rated-tool",
      "featured": true,
      "featuredOrder": 1,
      "score": 0.14844,
      "activity": 17.3,
      "places": { "date": 6, "activity": 1 },
      "engagement": {
        "views": 1250,
        "votes": 45,
        "avgRating": 4.2,
        "favorites": 89,
        "comments": 12
      },
      "ageInDays": 15
    }
  ]
}
```

### Usage Example

```ts
// Fetch top 10 most popular items
const res = await fetch('/api/items/popularity-scores?limit=10&locale=en');
const { items, totalItems } = await res.json();

items.forEach(item => {
  console.log(`#${item.rank} ${item.name} - Score: ${item.score}`);
});
```

### Notes

- The order is computed by `lib/popularity.ts`, which the listings use too.
- `featuredOrder` is the "Display Order" of an item an admin features, else `null`. It goes before the score. It is also `null` for every item while the admin's featured items cannot be read from the database.
- `score` compares an item with the others, the featured ones among themselves: it means nothing outside this list.
- `activity` is cached for an hour; `engagement` holds the counts as of now.
- Items that tie keep the order of the catalogue, newest first.

### Related Source Files

| File | Purpose |
|------|---------|
| `template/app/api/items/engagement/route.ts` | Engagement metrics endpoint |
| `template/app/api/items/popularity-scores/route.ts` | Popularity scoring endpoint |
| `template/lib/db/queries/engagement.queries.ts` | Database queries for engagement data |
| `template/lib/content.ts` | `getCachedItems` for item data |
