#!/usr/bin/env bash
# Measures the glibc floor of the Linux release artifacts and compares it with
# the floors the docs and CHANGELOG promise, so a new base image cannot raise
# one silently and a lower measurement cannot leave the docs stale.
#
# The floor of a binary is the highest NON-weak GLIBC_x.y version it references
# (`objdump -p`, "Version References", flag 0x00; a weak reference, flag 0x02,
# is bound only when present and never raises the floor). One floor per class:
#   swarmd     target/$TARGET/release/swarmd
#   desktop    target/$TARGET/release/swarm-desktop
#   appimage   every usr/lib/**/*.so* the AppImage bundles, extracted with
#              `--appimage-extract` (the highest across them, and the file that
#              sets it)
# Each measured value must equal its floor, in either direction. A class whose
# floor variable is unset or empty is only reported (a binary that is not built
# is then skipped). Writes a table to
# $GITHUB_STEP_SUMMARY when it is set.
#
# Usage: TARGET=<triple> [SWARMD_GLIBC_FLOOR=x.y] [DESKTOP_GLIBC_FLOOR=x.y]
#        [APPIMAGE_GLIBC_FLOOR=x.y] glibc-floor.sh   (from the repo root)
# Needs: bash, binutils (`objdump`), awk, GNU coreutils and findutils.
set -euo pipefail

target=${TARGET:?TARGET is required}
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
status=0

if ! command -v objdump >/dev/null; then
  echo "::error::objdump not found (binutils)"
  exit 1
fi

# max_nonweak <elf>...: prints "<version><TAB><file>" for the highest non-weak
# GLIBC_ version any of the files references (the first file wins a tie), or
# nothing when none does. A file objdump cannot read is skipped.
max_nonweak() {
  local best='' best_file='' file version
  for file in "$@"; do
    version=$(objdump -p "$file" 2>/dev/null | awk '
      /^Version References:/ { in_refs = 1; next }
      in_refs && /^[^ ]/ { in_refs = 0 }
      in_refs && $2 == "0x00" && $4 ~ /^GLIBC_[0-9.]+$/ { sub(/^GLIBC_/, "", $4); print $4 }
    ' | sort -uV | tail -n1) || true
    if [[ -z $version ]]; then continue; fi
    if [[ -z $best || $(printf '%s\n%s\n' "$version" "$best" | sort -V | tail -n1) != "$best" ]]; then
      best=$version
      best_file=$file
    fi
  done
  if [[ -n $best ]]; then printf '%s\t%s\n' "$best" "$best_file"; fi
}

# report <class> <floor> <elf>...: measures, prints and tabulates one class.
report() {
  local class=$1 floor=$2 result version file verdict
  shift 2
  # With no floor to check, a file that was not built is only noted.
  if [[ -z $floor && ! -e $1 ]]; then
    echo "$class: $1 does not exist; not measured"
    echo "| $class | not built | | unchecked | unchecked |" >>"$summary"
    return
  fi
  result=$(max_nonweak "$@")
  if [[ -z $result ]]; then
    echo "::error::$class: no non-weak GLIBC_ symbol version found in $*"
    echo "| $class | none found | | ${floor:-unchecked} | FAIL |" >>"$summary"
    status=1
    return
  fi
  version=${result%%$'\t'*}
  file=${result#*$'\t'}
  file=${file#"$PWD"/}
  file=${file#"${scratch:-/nonexistent}"/squashfs-root/}
  if [[ -z $floor ]]; then
    verdict=unchecked
  elif [[ $version == "$floor" ]]; then
    verdict=ok
  else
    verdict=FAIL
    echo "::error::$class needs glibc $version (set by $file), not the $floor floor; the docs and CHANGELOG state the floor, so change both together"
    status=1
  fi
  echo "$class needs glibc $version (floor ${floor:-unchecked}), set by $file"
  echo "| $class | $version | \`$file\` | ${floor:-unchecked} | $verdict |" >>"$summary"
}

{
  echo "### glibc floor of the Linux binaries"
  echo
  echo "| Artifact | Highest non-weak GLIBC_ | Set by | Floor | Result |"
  echo "| --- | --- | --- | --- | --- |"
} >>"$summary"

report swarmd "${SWARMD_GLIBC_FLOOR:-}" "target/$target/release/swarmd"
report desktop "${DESKTOP_GLIBC_FLOOR:-}" "target/$target/release/swarm-desktop"

# The AppImage's bundled libraries, extracted into a scratch directory.
images=()
while IFS= read -r image; do images+=("$image"); done < <(find "$PWD/target/$target/release/bundle/appimage" -name '*.AppImage' 2>/dev/null | sort)
if ((${#images[@]} != 1)); then
  echo "::error::expected one AppImage under target/$target/release/bundle/appimage, found ${#images[@]}"
  echo "| appimage | no AppImage | | ${APPIMAGE_GLIBC_FLOOR:-unchecked} | FAIL |" >>"$summary"
  status=1
else
  scratch=$(mktemp -d)
  trap 'rm -rf "$scratch"' EXIT
  libs=()
  if (cd "$scratch" && "${images[0]}" --appimage-extract >/dev/null); then
    while IFS= read -r -d '' lib; do libs+=("$lib"); done < <(find "$scratch/squashfs-root/usr/lib" -type f \( -name '*.so' -o -name '*.so.*' \) -print0 | sort -z)
  else
    echo "::error::${images[0]} --appimage-extract failed"
    echo "| appimage | extract failed | | ${APPIMAGE_GLIBC_FLOOR:-unchecked} | FAIL |" >>"$summary"
    exit 1
  fi
  if ((${#libs[@]} == 0)); then
    echo "::error::the AppImage bundles no usr/lib/**/*.so* files"
    echo "| appimage | no libraries | | ${APPIMAGE_GLIBC_FLOOR:-unchecked} | FAIL |" >>"$summary"
    status=1
  else
    report "appimage (${#libs[@]} libraries)" "${APPIMAGE_GLIBC_FLOOR:-}" "${libs[@]}"
  fi
fi

exit "$status"
