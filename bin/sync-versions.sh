#!/usr/bin/env bash
#
# Copies the version in .release-please-manifest.json into the plugin header,
# WP_RTC_VERSION, readme.txt's Stable tag, package.json and package-lock.json,
# and stamps it over every `n.e.x.t` placeholder outside the vendored Gutenberg.
#
# The release-please workflow runs this on each release pull request, and a
# maintainer can run it locally with `bash bin/sync-versions.sh`.

set -euo pipefail

cd "$(dirname "$0")/.."

MAIN='real-time-collaboration.php'
VERSION=$(jq -r '."."' .release-please-manifest.json)

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
	echo "Could not read a version from .release-please-manifest.json" >&2
	exit 1
fi

# `sed -i.bak` works on both GNU sed (Linux CI) and BSD sed (macOS).
sed -i.bak "s|^\( \* Version: *\).*$|\1${VERSION}|" "$MAIN"
sed -i.bak "s|^\(define( 'WP_RTC_VERSION', '\)[^']*\(' );\)|\1${VERSION}\2|" "$MAIN"
sed -i.bak "s|^Stable tag: .*$|Stable tag: ${VERSION}|" readme.txt
rm -f "${MAIN}.bak" readme.txt.bak

grep -Eq "^ \* Version: +${VERSION//./\\.}$" "$MAIN" \
	|| { echo "Failed to update the plugin header version in ${MAIN}" >&2; exit 1; }
grep -qFx "define( 'WP_RTC_VERSION', '${VERSION}' );" "$MAIN" \
	|| { echo "Failed to update WP_RTC_VERSION in ${MAIN}" >&2; exit 1; }

grep -qFx "Stable tag: ${VERSION}" readme.txt \
	|| { echo "Failed to update the Stable tag in readme.txt" >&2; exit 1; }

npm version "$VERSION" --no-git-tag-version --allow-same-version >/dev/null

# git grep exits 1 when nothing matches, which pipefail would turn into a silent failure.
{ git grep -lz 'n\.e\.x\.t' -- . ':!gutenberg' ':!.github' ':!CHANGELOG.md' ':!bin/sync-versions.sh' ':!AGENTS.md' || true; } \
	| while IFS= read -r -d '' file; do
		sed -i.bak "s/n\.e\.x\.t/${VERSION}/g" "$file"
		rm -f "${file}.bak"
	done

echo "Synced all version references to ${VERSION}"
