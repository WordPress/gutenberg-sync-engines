#!/usr/bin/env bash
# Builds real-time-collaboration.zip: a self-contained, ready-to-install
# WordPress plugin. The zip bundles the pinned Gutenberg plugin (built from
# the gutenberg/ folder) so the collaborative-editing framework is present
# on any WordPress installation — the plugin entry loads the bundled copy
# when no other Gutenberg is active.
#
# Prerequisites (the release workflow runs these; locally, run them once):
#   npm ci
#   cd gutenberg && npm ci --ignore-scripts && npm run build && cd ..
#
# Usage: npm run plugin-zip

set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -d gutenberg/build ]; then
	echo "error: gutenberg/build is missing. Build the bundled Gutenberg first:" >&2
	echo "  cd gutenberg && npm ci --ignore-scripts && npm run build" >&2
	exit 1
fi

echo "Building the plugin bundle..."
npm run build

DIST=dist/real-time-collaboration
rm -rf dist real-time-collaboration.zip
mkdir -p "$DIST"

echo "Staging plugin files..."
cp real-time-collaboration.php uninstall.php readme.txt README.md CHANGELOG.md LICENSE "$DIST/"
rsync -a build/ "$DIST/build/"
# Server PHP. Dev-only artifacts (composer vendor dirs, node_modules)
# are excluded.
rsync -a --exclude vendor/ --exclude node_modules/ includes/ "$DIST/includes/"

# The bundled Gutenberg plugin: the same file list Gutenberg's own release
# zip ships (see gutenberg/tools/release/plugin-files.mts), minus its non-public
# icon pruning (harmless extras).
echo "Staging the bundled Gutenberg plugin..."
mkdir -p "$DIST/gutenberg"
cp gutenberg/gutenberg.php gutenberg/readme.txt gutenberg/changelog.txt gutenberg/README.md "$DIST/gutenberg/"
rsync -a gutenberg/lib/ "$DIST/gutenberg/lib/"
rsync -a gutenberg/build/ "$DIST/gutenberg/build/"
if [ -d gutenberg/build-module ]; then
	rsync -a gutenberg/build-module/ "$DIST/gutenberg/build-module/"
fi
mkdir -p "$DIST/gutenberg/packages/block-serialization-default-parser"
cp gutenberg/packages/block-serialization-default-parser/*.php \
	"$DIST/gutenberg/packages/block-serialization-default-parser/"
mkdir -p "$DIST/gutenberg/packages/icons/src/library"
cp gutenberg/packages/icons/src/manifest.php "$DIST/gutenberg/packages/icons/src/"
cp gutenberg/packages/icons/src/library/*.svg "$DIST/gutenberg/packages/icons/src/library/"

echo "Creating real-time-collaboration.zip..."
( cd dist && zip -rq ../real-time-collaboration.zip real-time-collaboration )
rm -rf dist

du -h real-time-collaboration.zip
