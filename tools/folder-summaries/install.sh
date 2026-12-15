#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "Usage: install.sh <worktree> <dir>" >&2
}

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit 0
fi

if [ "$#" -ne 2 ]; then
  usage
  exit 2
fi

WORKTREE_INPUT="$1"
SECTIONS_INPUT="$2"

WORKTREE_ABS=$(cd "$WORKTREE_INPUT" 2>/dev/null && pwd -P) || {
  echo "Error: worktree directory not found: $WORKTREE_INPUT" >&2
  exit 2
}
SECTIONS_ABS=$(cd "$SECTIONS_INPUT" 2>/dev/null && pwd -P) || {
  echo "Error: sections directory not found: $SECTIONS_INPUT" >&2
  exit 2
}

if [ ! -f "$SECTIONS_ABS/manifest.tsv" ]; then
  echo "Error: missing manifest.tsv in $SECTIONS_ABS" >&2
  exit 2
fi
if [ ! -f "$SECTIONS_ABS/manifest.json" ]; then
  echo "Error: missing manifest.json in $SECTIONS_ABS" >&2
  exit 2
fi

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

MANIFEST_OUT="$GIT_DIR/archlens-folder-summaries.manifest"
if [ -e "$MANIFEST_OUT" ]; then
  echo "Error: ArchLens folder summaries are already installed in $WORKTREE_ABS ($MANIFEST_OUT exists); run uninstall.sh first" >&2
  exit 2
fi

# Revision check: sections must be pinned and match this worktree's HEAD full SHA.
HEAD_SHA=$(git -C "$WORKTREE_ABS" rev-parse --verify HEAD 2>/dev/null) || {
  echo "Error: worktree has no valid HEAD commit: $WORKTREE_ABS" >&2
  exit 2
}
MANIFEST_REV=$(node -e '
  const fs = require("node:fs");
  const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (m.pinned === false || typeof m.revision !== "string" || !/^[0-9a-f]{40,64}$/i.test(m.revision)) {
    process.exit(1);
  }
  process.stdout.write(m.revision);
' "$SECTIONS_ABS/manifest.json" 2>/dev/null || true)
if [ -z "$MANIFEST_REV" ] || [ "$MANIFEST_REV" != "$HEAD_SHA" ]; then
  echo "Error: sections revision ${MANIFEST_REV:-<unpinned/missing>} does not exactly match worktree HEAD $HEAD_SHA" >&2
  exit 2
fi

TMP_MANIFEST=$(mktemp)
TMP_PLAN=$(mktemp)
trap 'rm -f "$TMP_MANIFEST" "$TMP_PLAN"' EXIT

installed_count=0
appended_count=0
created_count=0
skipped_count=0

# Pre-validate every target before modifying any file in the worktree.
while IFS=$'\t' read -r rel_dir section_file _mod _tokens || [ -n "${rel_dir:-}" ]; do
  [ -n "${rel_dir:-}" ] || continue
  case "$rel_dir" in
    /*|*../*|*/..|..)
      echo "Error: unsafe relative directory in manifest: $rel_dir" >&2
      exit 2
      ;;
  esac
  case "$section_file" in
    */*|..|.)
      echo "Error: unsafe section filename in manifest: $section_file" >&2
      exit 2
      ;;
  esac
  section_path="$SECTIONS_ABS/$section_file"
  if [ ! -f "$section_path" ]; then
    echo "Error: missing section file $section_path" >&2
    exit 2
  fi

  if [ "$rel_dir" = "." ] || [ "$section_file" = "_root.md" ]; then
    # Never touch the repo-root instruction file.
    skipped_count=$((skipped_count + 1))
    continue
  fi

  target_dir="$WORKTREE_ABS/$rel_dir"
  if [ ! -d "$target_dir" ]; then
    echo "Warning: skipping missing directory $rel_dir in worktree" >&2
    skipped_count=$((skipped_count + 1))
    continue
  fi

  target_dir_abs=$(cd "$target_dir" && pwd -P)
  case "$target_dir_abs" in
    "$WORKTREE_ABS"|"$WORKTREE_ABS"/*) ;;
    *)
      echo "Error: directory resolves outside worktree: $target_dir -> $target_dir_abs" >&2
      exit 2
      ;;
  esac

  agents_file="$target_dir_abs/AGENTS.md"
  claude_file="$target_dir_abs/CLAUDE.md"

  # Delivery rule: AGENTS.md if present, else CLAUDE.md (create CLAUDE.md only when neither exists).
  if [ -L "$agents_file" ]; then
    echo "Error: refusing to modify symlinked summary file: $agents_file" >&2
    exit 2
  fi
  if [ -e "$agents_file" ]; then
    target_file="$agents_file"
    mode="APPEND"
  elif [ -L "$claude_file" ]; then
    echo "Error: refusing to modify symlinked summary file: $claude_file" >&2
    exit 2
  elif [ -e "$claude_file" ]; then
    target_file="$claude_file"
    mode="APPEND"
  else
    target_file="$claude_file"
    mode="CREATE"
  fi
  rel_target=${target_file#"$WORKTREE_ABS"/}

  if [ "$mode" = "CREATE" ] && git --literal-pathspecs -C "$WORKTREE_ABS" ls-files --error-unmatch -- "$rel_target" >/dev/null 2>&1; then
    echo "Error: refusing to replace a tracked summary file deleted from the worktree: $rel_target" >&2
    exit 2
  fi

  if [ "$mode" = "APPEND" ] && [ ! -f "$target_file" ]; then
    echo "Error: target summary path is not a regular file: $target_file" >&2
    exit 2
  fi

  if [ "$mode" = "APPEND" ] && grep -qF '<!-- archlens:start -->' "$target_file"; then
    echo "Error: ${target_file#"$WORKTREE_ABS"/} already contains <!-- archlens:start -->" >&2
    exit 2
  fi

  if [ "$mode" = "APPEND" ]; then
    orig_bytes=$(wc -c < "$target_file" | tr -d ' ')
    sep=0
    if [ "$orig_bytes" -gt 0 ]; then
      last_two=$(tail -c 2 "$target_file" | od -An -tx1 | tr -d ' \n')
      last_one=$(tail -c 1 "$target_file" | od -An -tx1 | tr -d ' \n')
      if [ "$last_two" = "0a0a" ]; then sep=0
      elif [ "$last_one" = "0a" ]; then sep=1
      else sep=2
      fi
    fi
    if git --literal-pathspecs -C "$WORKTREE_ABS" ls-files --error-unmatch -- "$rel_target" >/dev/null 2>&1; then
      mode=APPEND_TRACKED
      if git --literal-pathspecs -C "$WORKTREE_ABS" ls-files -t -- "$rel_target" | awk 'substr($0, 1, 2) == "S " { found = 1 } END { exit !found }'; then
        had_skip=1
      else
        had_skip=0
      fi
    else
      mode=APPEND_UNTRACKED
      had_skip=0
    fi
    installed_sha=$(
      { cat "$target_file"; if [ "$sep" -gt 0 ]; then head -c "$sep" /dev/zero | tr '\000' '\n'; fi; cat "$section_path"; } | git --literal-pathspecs -C "$WORKTREE_ABS" hash-object --path="$rel_target" --stdin
    )
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$mode" "$rel_target" "$sep" "$installed_sha" "$had_skip" "$section_path" >> "$TMP_PLAN"
    printf '%s\t%s\t%s\t%s\t%s\n' "$mode" "$rel_target" "$sep" "$installed_sha" "$had_skip" >> "$TMP_MANIFEST"
  else
    printf 'CREATE\t%s\t0\t-\t0\t%s\n' "$rel_target" "$section_path" >> "$TMP_PLAN"
    printf 'CREATE\t%s\n' "$rel_target" >> "$TMP_MANIFEST"
  fi
done < "$SECTIONS_ABS/manifest.tsv"

mv "$TMP_MANIFEST" "$MANIFEST_OUT"

while IFS=$'\t' read -r mode rel_target sep installed_sha had_skip section_path; do
  [ -n "$mode" ] || continue
  target_file="$WORKTREE_ABS/$rel_target"

  case "$mode" in
  APPEND_TRACKED|APPEND_UNTRACKED)
    if [ "$sep" -gt 0 ]; then head -c "$sep" /dev/zero | tr '\000' '\n' >> "$target_file"; fi
    cat "$section_path" >> "$target_file"
    if [ "$mode" = "APPEND_TRACKED" ]; then
      git --literal-pathspecs -C "$WORKTREE_ABS" update-index --skip-worktree -- "$rel_target"
    fi
    appended_count=$((appended_count + 1))
    ;;
  CREATE)
    cp "$section_path" "$target_file"
    # Keep the created file out of git status, `git add -A`, and commits in THIS worktree only.
    if ! git --literal-pathspecs -C "$WORKTREE_ABS" check-ignore -q -- "$rel_target" 2>/dev/null; then
      git --literal-pathspecs -C "$WORKTREE_ABS" add -N -- "$rel_target"
      git --literal-pathspecs -C "$WORKTREE_ABS" update-index --skip-worktree -- "$rel_target"
    fi
    created_count=$((created_count + 1))
    ;;
  esac
  installed_count=$((installed_count + 1))
done < "$TMP_PLAN"

echo "Installed $installed_count ArchLens folder summaries in $WORKTREE_ABS ($appended_count appended, $created_count created, $skipped_count skipped); manifest: $MANIFEST_OUT"
