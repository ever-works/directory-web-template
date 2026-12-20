#!/usr/bin/env bash
# Writes the content repository the CI e2e suite runs against (`.github/workflows/e2e.yml`,
# step "Prepare content directory"). CI never clones the real DATA_REPOSITORY (the placeholder
# would 401), so this stub is the whole catalogue: change it here, not in the workflow.
#
# Usage (from anywhere): bash apps/web-e2e/scripts/seed-ci-content.sh [target-dir]
#   target-dir  defaults to apps/web/.content. It must not exist yet or be empty: the script
#               never writes over a real clone.
# DATA_REPOSITORY becomes the stub's `origin` remote (CI sets it; the placeholder otherwise).
#
# What the suite relies on (keep the specs named here in step when you change it):
#   - `.works/works.yml`: site config. Without it `config.auth` is undefined, the /auth/signin
#     form never renders and global-setup times out waiting for `#email`.
#   - `sample-item-one` / `sample-item-two` (approved) and `sample-item-three` (pending), in
#     `productivity`, tagged `e2e` and `sample`: the items-review spec (something to approve or
#     reject), multi-word-item-search.spec.ts (exact search results), sponsor-ads-paid-window.spec.ts.
#     No other item may carry the words "sample", "placeholder" or "e2e" anywhere the search reads
#     (name, description, category, tags), or those searches find more than the two.
#   - 30 approved `scroll-fixture-NN` items in `developer-tools`, tagged `open-source`: a category
#     of three 12-item listing pages and a tag of 30 (13 to 60 items, at least three pages), for
#     listing-infinite-scroll-taxonomy.spec.ts and listing-infinite-scroll.spec.ts. They and the
#     three items beside them are dated before the sample items, so a newest-first listing still
#     starts with those.
#   - admin/tags.spec.ts renames and deletes the first tag of the admin list, which sorts by name:
#     `css` ("CSS"), which only the three items outside the scroll fixture carry and no spec needs.
#   - admin/collections.spec.ts does the same with the first collection: `e2e-collection` ("E2E
#     Collection"), which is empty. `scroll-collection` sorts after it and lists `scroll-fixture-01`
#     to `06`, for card-engagement-counts.spec.ts.
#   - `scroll-fixture-01` to `03` name "Grid Maker", a product outside the directory, as what they
#     are an alternative to (01 and 02 as open-source ones), so `/alternatives/grid-maker` lists
#     both groups: card-engagement-counts.spec.ts and item-relations.spec.ts.
#   - Every renderable item field is set, so listing cards never print "undefined"
#     (listing-overall-page-error-state spec).
#   - Blog posts (Spec 050), legal pages (legal-frontmatter-metadata.spec.ts, with
#     E2E_STATIC_PAGES_SEEDED=true in the workflow) and a hostile-frontmatter page: see below.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
content="${1:-$repo_root/apps/web/.content}"
data_repository="${DATA_REPOSITORY:-https://github.com/ever-works/ci-fixture-empty}"

# Write only into an absent or empty directory. A target that cannot be listed is refused, since we cannot tell
# it is empty: find exits non-zero on any read error. -H makes find look inside a target that is a symlink, as the
# writes below do. find's own -print writes the entry's full path, so even a name made only of newlines leaves
# non-empty output (no -exec, so no external command can fail silently).
if [ -e "$content" ]; then
	if [ ! -d "$content" ]; then
		echo "seed-ci-content: $content is not a directory; refusing to write into it." >&2
		exit 1
	fi
	if ! first_entry="$(find -H "$content" -mindepth 1 -maxdepth 1 -print -quit)"; then
		echo "seed-ci-content: cannot list $content; refusing to write into it." >&2
		exit 1
	fi
	if [ -n "$first_entry" ]; then
		echo "seed-ci-content: $content exists and is not empty; refusing to write over it." >&2
		exit 1
	fi
fi

mkdir -p "$content/.works" "$content/data" "$content/posts/authors" "$content/pages"

cat >"$content/.works/works.yml" <<'YAML'
company_name: E2E
item_name: Item
items_name: Items
copyright_year: 2026
content_table: true
pagination:
  type: standard
  # Kept from the three-item seed. The listing pages at 12 items (PER_PAGE, apps/web/lib/paginate.ts),
  # so the 35 approved items below make three discover pages.
  itemsPerPage: 2
# Blog posts-per-page (Spec 050). Two, so the four published posts below produce a second page
# and the blog pagination spec has a `Next` control to click.
blog:
  pagination:
    per_page: 2
auth:
  credentials: true
settings:
  categories_enabled: true
  tags_enabled: true
  companies_enabled: true
  surveys_enabled: true
  comparisons_enabled: true
YAML

cat >"$content/categories.yml" <<'YAML'
- id: productivity
  name: Productivity
- id: testing
  name: Testing
- id: web-development
  name: Web Development
- id: developer-tools
  name: Developer Tools
YAML

cat >"$content/tags.yml" <<'YAML'
- id: e2e
  name: E2E
- id: sample
  name: Sample
- id: open-source
  name: Open Source
- id: css
  name: CSS
YAML

cat >"$content/collections.yml" <<'YAML'
- id: e2e-collection
  name: E2E Collection
  description: Placeholder collection for CI
- id: scroll-collection
  name: Scroll Collection
  description: Six listing fixtures
  items:
    - scroll-fixture-01
    - scroll-fixture-02
    - scroll-fixture-03
    - scroll-fixture-04
    - scroll-fixture-05
    - scroll-fixture-06
YAML

# Blog posts (Spec 050). Four published posts across three categories (Product Updates /
# Tutorials / Industry Insights) and three tags, plus one draft that must stay hidden: enough for
# the blog listing, search, taxonomy and pagination specs to run their data-dependent branches
# instead of skipping. Newest first: alpha (Mar) > beta (Feb) > gamma (Jan) > epsilon (2025).
#
# `epsilon` deliberately carries a filename that is neither ASCII nor space-free. Its slug is the
# filename, so its URL only works if the in-app link, the feed, the sitemap and the post route all
# agree on the percent-encoded form. It reuses an existing category so the taxonomy fixture still
# has exactly three.
cat >"$content/posts/alpha-release-notes.en.md" <<'MD'
---
title: Alpha release notes
description: What shipped in the alpha release.
author: E2E Author
date: 2026-03-01
category: Product Updates
tags:
  - release
  - e2e
---

The alpha release adds pagination, search and taxonomy pages.
MD
cat >"$content/posts/beta-tutorial.en.md" <<'MD'
---
title: Beta tutorial for authors
description: A short tutorial for content authors.
author: E2E Author
date: 2026-02-01
category: Tutorials
tags:
  - guide
---

This tutorial explains how to write a post with frontmatter.
MD
cat >"$content/posts/gamma-industry-notes.en.md" <<'MD'
---
title: Gamma industry notes
excerpt: Observations from the wider industry.
author: E2E Author
publishedAt: 2026-01-05 09:00
categories:
  - Industry Insights
tags:
  - e2e
---

Industry notes body copy, long enough to produce a reading time.
MD
cat >"$content/posts/épsilon release notes.en.md" <<'MD'
---
title: Epsilon release notes
description: A post whose filename is neither ASCII nor space-free.
author: E2E Author
publishedAt: 2025-11-05 09:00
category: Product Updates
tags:
  - release
---

Epsilon notes body copy, long enough to produce a reading time.
MD
cat >"$content/posts/delta-draft.en.md" <<'MD'
---
title: Delta draft that must stay hidden
draft: true
date: 2026-04-01
---

This draft must never appear on the listing.
MD
cat >"$content/posts/authors/e2e-author.md" <<'MD'
---
name: E2E Author
url: https://example.com/e2e-author
---
MD

# write_item <slug> <name> <description> <category> <tags, comma-separated> <status> <date> [icon]
# One item file with every renderable field set. <date> is the submitted, reviewed and updated time.
# The default icon is a file of the app, for which a card shows the fallback symbol: an icon on
# another host makes every card wait for the network of the test machine, and dozens of slow icons
# held back the pages the browser specs measure. The sample items pass an address on another host,
# so a card and a detail page with a real `<img>` stay covered.
write_item() {
	local slug=$1 name=$2 description=$3 category=$4 tags=$5 status=$6 date=$7 icon=${8:-/logo-symbol.png}
	local tag
	local -a tag_list
	IFS=',' read -ra tag_list <<<"$tags"
	mkdir -p "$content/data/$slug"
	{
		printf 'name: %s\n' "$name"
		printf 'description: %s\n' "$description"
		printf 'source_url: https://example.com/%s\n' "$slug"
		printf 'icon_url: %s\n' "$icon"
		printf 'category: %s\n' "$category"
		printf 'tags:\n'
		for tag in "${tag_list[@]}"; do printf '  - %s\n' "$tag"; done
		printf 'featured: false\n'
		printf 'status: %s\n' "$status"
		printf 'submitted_by: admin@e2e.local\n'
		printf 'submitted_at: %s\n' "$date"
		printf 'reviewed_by: admin@e2e.local\n'
		printf 'reviewed_at: %s\n' "$date"
		printf 'updated_at: %s\n' "$date"
	} >"$content/data/$slug/$slug.yml"
}

# Two approved items + one pending, for the items-review, search and sponsor-ad specs.
for entry in 'sample-item-one|approved' 'sample-item-two|approved' 'sample-item-three|pending'; do
	slug="${entry%%|*}"
	status="${entry##*|}"
	write_item "$slug" "Sample $slug" "CI placeholder item $slug" productivity 'e2e,sample' "$status" '2026-01-01 00:00' \
		"https://example.com/$slug/icon.png"
done

# The infinite-scroll fixture: 30 approved items sharing one category and one tag, one per day of
# December 2025 (distinct dates keep every date sort stable).
for n in $(seq -w 1 30); do
	write_item "scroll-fixture-$n" "Scroll Fixture $n" "Listing fixture $n of the Developer Tools category and the Open Source tag" \
		developer-tools open-source approved "2025-12-$n 00:00"
done

# Typed relations (Spec 070): three alternatives to one product, in both groups of its page.
for entry in '01|open_source_alternative_to' '02|open_source_alternative_to' '03|alternative_to'; do
	slug="scroll-fixture-${entry%%|*}"
	printf 'relations:\n  - type: %s\n    name: Grid Maker\n' "${entry##*|}" >>"$content/data/$slug/$slug.yml"
done

# Items outside that tag: two in another category, one in the same category, so the category
# (31 items) and the tag (30) are different lists and a filter that ignored them would show.
write_item grid-layout-kit 'Grid Layout Kit' 'Responsive grid layouts for directory pages' web-development css approved '2025-11-03 00:00'
write_item markup-linter 'Markup Linter' 'Checks page markup for broken structure' web-development css approved '2025-11-02 00:00'
write_item style-token-builder 'Style Token Builder' 'Builds design tokens from a style sheet' developer-tools css approved '2025-11-01 00:00'

# Markdown-backed static info pages. `pages/<slug>.<locale>.md` is the data-repository convention
# the template reads through `fetchPageContent`; seeding the two legal pages here means CI
# exercises the real frontmatter -> SEO metadata path (`legal-frontmatter-metadata.spec.ts`)
# instead of only the route's built-in fallback copy.
cat >"$content/pages/terms-of-service.en.md" <<'MD'
---
title: CI Fixture Terms of Service
description: Terms and conditions for using this CI fixture directory service
lastUpdated: '2026-01-01'
---

## Acceptance of Terms

By using this directory you agree to these terms. This copy exists so the
end-to-end suite can assert that page content and SEO metadata are read
from the data repository rather than from the template fallback.

## Use of the Service

You may browse and submit entries subject to the rules published here.
MD
cat >"$content/pages/privacy-policy.en.md" <<'MD'
---
title: CI Fixture Privacy Policy
description: How this CI fixture directory collects, uses and protects your information
lastUpdated: '2026-01-01'
---

## Information We Collect

This copy exists so the end-to-end suite can assert that page content and
SEO metadata are read from the data repository rather than from the
template fallback.

## How We Use Information

Account details are used only to operate the directory.
MD
# Hostile frontmatter fixture. Every field here is a legal YAML value that is NOT a string, which
# is what author-supplied frontmatter can actually contain. `frontmatter-hostile` is a slug no
# other spec visits, so it exercises `pages/[slug]` without changing what the rest of the suite sees.
cat >"$content/pages/frontmatter-hostile.en.md" <<'MD'
---
title:
  nested: not a string
description:
  nested: not a string either
lastUpdated: 2026
---

## Hostile Frontmatter

The frontmatter above parses to mappings and a number rather than to
strings. The route must fall back to its slug-derived title and emit
no metadata, instead of rendering `[object Object]` or crashing.
MD

# The runtime's hasUsableContent() check requires a `.git` directory inside `.content/` when
# DATA_REPOSITORY is set. CI does not clone the real data repository (it would 401 on the
# placeholder), so the stub becomes a git repository with an `origin` remote matching
# DATA_REPOSITORY, so isomorphic-git's pull/sync calls have a remote name to resolve (they swallow
# network errors on fetch but throw a MissingParameterError when no remote exists at all).
git init --quiet "$content"
git -C "$content" remote add origin "$data_repository"
# Committer identity in the repository's own config, so runtime calls (isomorphic-git's git.pull)
# that need a committer name don't crash with MissingNameError.
git -C "$content" config user.email "ci@e2e.local"
git -C "$content" config user.name "ci"
git -C "$content" config commit.gpgsign false
git -C "$content" add .
git -C "$content" commit --quiet -m "ci: seed content stub"
# Pretend `main` is at this commit on origin too: the git service walks refs/remotes/origin/main
# when computing version / commit info.
git -C "$content" branch -M main
git -C "$content" update-ref refs/remotes/origin/main HEAD

echo "seed-ci-content: wrote $(find "$content/data" -name '*.yml' | wc -l | tr -d ' ') items to $content"
