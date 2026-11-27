#!/bin/sh
# Check what each package would actually publish: pack it the way `pnpm publish`
# does (prepack included, `workspace:*` rewritten), then lint the tarball rather
# than the source tree. publint catches manifest mistakes; attw catches types
# that resolve differently for CJS and ESM consumers — the defect that shipped
# in every package's original `exports`.
set -eu
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
status=0
for dir in packages/*/; do
  name=$(node -p "require('./${dir}package.json').name")
  (cd "$dir" && pnpm pack --pack-destination "$out" >/dev/null)
  tarball=$(ls -t "$out"/*.tgz | head -1)
  echo "== $name"
  pnpm exec publint --strict "$tarball" || status=1
  pnpm exec attw "$tarball" --profile node16 --format table-flipped || status=1
done
exit $status
