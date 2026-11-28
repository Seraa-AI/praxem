#!/bin/sh
# Check what each package would actually publish: pack it the way `pnpm publish`
# does (prepack included, `workspace:*` rewritten), then lint the tarball rather
# than the source tree. publint catches manifest mistakes; attw catches types
# that resolve differently for CJS and ESM consumers — the defect that shipped
# in every package's original `exports`.
set -eu
# Build first, as the release does. CI otherwise builds a package only when
# something depends on it, so a package nothing in the repo imports would be
# packed without its `dist` and fail here for a reason the release never has.
pnpm turbo run build --filter='./packages/*' --output-logs=errors-only >/dev/null
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
status=0
for dir in packages/*/; do
  # A directory a branch switch left behind holds build output and no manifest.
  [ -f "${dir}package.json" ] || continue
  name=$(node -p "require('./${dir}package.json').name")
  (cd "$dir" && pnpm pack --pack-destination "$out" >/dev/null)
  tarball=$(ls -t "$out"/*.tgz | head -1)
  echo "== $name"
  pnpm exec publint --strict "$tarball" || status=1
  pnpm exec attw "$tarball" --profile node16 --format table-flipped || status=1
done
exit $status
