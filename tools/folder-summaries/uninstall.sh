#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "Usage: uninstall.sh <worktree>" >&2
}

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit 0
fi

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  usage
  exit 2
fi

WORKTREE_INPUT="$1"
WORKTREE_ABS=$(cd "$WORKTREE_INPUT" 2>/dev/null && pwd -P) || {
  echo "Error: worktree directory not found: $WORKTREE_INPUT" >&2
  exit 2
}

GIT_TOPLEVEL=$(git -C "$WORKTREE_ABS" rev-parse --show-toplevel 2>/dev/null) || {
  echo "Error: not a git working tree: $WORKTREE_ABS" >&2
  exit 2
}
GIT_TOPLEVEL_ABS=$(cd "$GIT_TOPLEVEL" && pwd -P)
if [ "$WORKTREE_ABS" != "$GIT_TOPLEVEL_ABS" ]; then
  echo "Error: <worktree> must be the git worktree root ($GIT_TOPLEVEL_ABS), got $WORKTREE_ABS" >&2
  exit 2
fi

GIT_DIR=$(cd "$WORKTREE_ABS" && git rev-parse --path-format=absolute --git-dir)
COMMON_DIR=$(cd "$WORKTREE_ABS" && git rev-parse --path-format=absolute --git-common-dir)
if [ "$GIT_DIR" = "$COMMON_DIR" ] || [ -d "$WORKTREE_ABS/.git" ]; then
  echo "Error: refusing to run on repo main checkout ($WORKTREE_ABS); pass a linked git worktree" >&2
  exit 2
fi

MANIFEST="$GIT_DIR/archlens-folder-summaries.manifest"
if [ ! -f "$MANIFEST" ]; then
  echo "Error: no install manifest found at $MANIFEST" >&2
  exit 2
fi

removed_count=0
restored_count=0

while IFS=$'\t' read -r mode rel_target field3 field4 field5 || [ -n "${mode:-}" ]; do
  [ -n "${mode:-}" ] || continue
  if [ "$mode" = "APPEND" ]; then
    # Read manifests written by the previous script version.
    sep=${field5:-0}
    installed_sha=
    had_skip=0
  else
    sep=${field3:-0}
    installed_sha=${field4:-}
    had_skip=${field5:-0}
  fi
  case "$rel_target" in
    /*|*../*|*/..|..)
      echo "Error: unsafe path in manifest: $rel_target" >&2
      exit 2
      ;;
  esac
  target_file="$WORKTREE_ABS/$rel_target"
  if [ "$mode" = "CREATE" ]; then
    if git --literal-pathspecs -C "$WORKTREE_ABS" ls-files --error-unmatch -- "$rel_target" >/dev/null 2>&1; then
      git --literal-pathspecs -C "$WORKTREE_ABS" update-index --no-skip-worktree -- "$rel_target"
      git --literal-pathspecs -C "$WORKTREE_ABS" rm -q --cached --ignore-unmatch -- "$rel_target"
    fi
    if [ -f "$target_file" ] && [ ! -L "$target_file" ]; then
      rm -f "$target_file"
      removed_count=$((removed_count + 1))
    fi
  elif [ "$mode" = "APPEND" ] || [ "$mode" = "APPEND_TRACKED" ] || [ "$mode" = "APPEND_UNTRACKED" ]; then
    if [ ! -f "$target_file" ] || [ -L "$target_file" ]; then
      echo "Error: expected file missing or symlinked: $target_file" >&2
      exit 2
    fi
    if [ "$mode" = "APPEND_UNTRACKED" ] && git --literal-pathspecs -C "$WORKTREE_ABS" ls-files --error-unmatch -- "$rel_target" >/dev/null 2>&1; then
      staged_entries=$(git --literal-pathspecs -C "$WORKTREE_ABS" ls-files --stage -- "$rel_target")
      staged_count=$(printf '%s\n' "$staged_entries" | awk 'NF { count++ } END { print count + 0 }')
      staged_sha=$(printf '%s\n' "$staged_entries" | awk 'NR == 1 { print $2 }')
      if [ "$staged_count" -ne 1 ] || [ -z "$installed_sha" ] || [ "$staged_sha" != "$installed_sha" ]; then
        echo "Error: staged user content differs from the installed summary: $rel_target" >&2
        exit 2
      fi
      staged_untracked=1
    else
      staged_untracked=0
    fi
    # Byte offsets preserve non-UTF-8 original content and reject half-removed markers.
    node -e '
      const fs = require("node:fs");
      const p = process.argv[1];
      const data = fs.readFileSync(p);
      const sep = Number(process.argv[2] || 0);
      const startMark = Buffer.from("<!-- archlens:start -->");
      const endMark = Buffer.from("<!-- archlens:end -->");
      const start = data.indexOf(startMark);
      const endAt = start < 0 ? data.indexOf(endMark) : data.indexOf(endMark, start + startMark.length);
      if (start < 0 && endAt < 0) process.exit(0);
      if (start < 0 || endAt < 0) {
        console.error("Error: incomplete ArchLens marker block; keeping manifest for retry: " + p);
        process.exit(2);
      }
      let end = endAt + endMark.length;
      if (data[end] === 10) end += 1;
      let from = start;
      for (let i = 0; i < sep && from > 0 && data[from - 1] === 10; i++) from -= 1;
      const stripped = Buffer.concat([data.subarray(0, from), data.subarray(end)]);
      fs.writeFileSync(p, stripped);
    ' "$target_file" "${sep:-0}"
    if [ "$staged_untracked" = 1 ]; then
      git --literal-pathspecs -C "$WORKTREE_ABS" rm -q --cached --force -- "$rel_target"
    elif [ "$mode" != "APPEND_UNTRACKED" ] && [ "${had_skip:-0}" != 1 ] && git --literal-pathspecs -C "$WORKTREE_ABS" ls-files --error-unmatch -- "$rel_target" >/dev/null 2>&1; then
      git --literal-pathspecs -C "$WORKTREE_ABS" update-index --no-skip-worktree -- "$rel_target"
    fi
    restored_count=$((restored_count + 1))
  else
    echo "Error: unknown manifest mode $mode" >&2
    exit 2
  fi
done < "$MANIFEST"

EXCLUDE_FILE="$COMMON_DIR/info/exclude"
WORKTREE_KEY=$(basename "$GIT_DIR")
EXCLUDE_START="# archlens-folder-summaries:start:${WORKTREE_KEY}"
EXCLUDE_END="# archlens-folder-summaries:end:${WORKTREE_KEY}"

# Only touch the shared exclude file when a legacy block for THIS worktree is actually present.
if [ -f "$EXCLUDE_FILE" ] && grep -qxF "$EXCLUDE_START" "$EXCLUDE_FILE"; then
  if ! awk -v start="$EXCLUDE_START" -v end="$EXCLUDE_END" '
    $0 == start { if (in_block) exit 1; in_block = 1; found = 1; next }
    $0 == end { if (!in_block) exit 1; in_block = 0; next }
    END { exit !(found && !in_block) }
  ' "$EXCLUDE_FILE"; then
    echo "Error: incomplete legacy exclude block for this worktree; leaving $EXCLUDE_FILE unchanged" >&2
    exit 2
  fi
  TMP_EXCLUDE=$(mktemp)
  trap 'rm -f "$TMP_EXCLUDE"' EXIT
  awk -v start="$EXCLUDE_START" -v end="$EXCLUDE_END" '
    $0 == start { skip = 1; next }
    $0 == end { skip = 0; next }
    !skip { print }
  ' "$EXCLUDE_FILE" > "$TMP_EXCLUDE"
  cat "$TMP_EXCLUDE" > "$EXCLUDE_FILE"
  rm -f "$TMP_EXCLUDE"
fi

rm -f "$MANIFEST"
echo "Uninstalled ArchLens folder summaries from $WORKTREE_ABS ($restored_count restored, $removed_count removed)"
