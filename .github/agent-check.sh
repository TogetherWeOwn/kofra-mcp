#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE

tmp_dir=""
cleanup() {
  if [[ -n "$tmp_dir" ]]; then
    rm -rf -- "$tmp_dir"
    tmp_dir=""
  fi
}

run_without_git() {
  local work_dir list_file rel dest
  tmp_dir="$(mktemp -d)" || exit 126
  trap cleanup EXIT
  trap 'cleanup; trap - TERM; kill -TERM $$' TERM
  trap 'cleanup; trap - INT; kill -INT $$' INT

  work_dir="$tmp_dir/work"
  list_file="$tmp_dir/files.nul"
  mkdir -p -- "$work_dir/.github" || exit 126

  for dir in .github/scripts .github/workflows .github/actions; do
    if [[ -d "$dir" && ! -L "$dir" ]]; then
      cp -RP -- "$dir" "$work_dir/.github/" || exit 126
    fi
  done
  for file in .github/ruleset.default-branch.json .github/TRIAGE_EXEMPTIONS.td .github/VOUCHED.td; do
    if [[ -f "$file" && ! -L "$file" ]]; then
      cp -P -- "$file" "$work_dir/$file" || exit 126
    fi
  done
  for file in .gitignore pnpm-workspace.yaml; do
    if [[ -f "$file" && ! -L "$file" ]]; then
      cp -P -- "$file" "$work_dir/$file" || exit 126
    fi
  done

  find . \
    \( -name .git -o -name node_modules -o -name dist -o -name build \
       -o -name .svelte-kit -o -name .wrangler -o -name target -o -name .t3 \
       -o -name coverage -o -name .cache -o -name 'playwright-report*' \
       -o -name 'test-results*' \) -prune \
    -o -type f \( -name '*package.json' -o -name '*Cargo.toml' -o -name '*Cargo.lock' \) -print0 \
    > "$list_file" || exit 126

  while IFS= read -r -d '' rel; do
    rel="${rel#./}"
    dest="$work_dir/$rel"
    mkdir -p -- "$(dirname -- "$dest")" || exit 126
    cp -P -- "$rel" "$dest" || exit 126
  done < "$list_file"

  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    git -C "$work_dir" init --quiet --initial-branch=main || exit 126
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    git -C "$work_dir" add -- . || exit 126

  (
    cd "$work_dir"
    node --test .github/scripts/*.test.cjs
    python3 -B -m unittest discover -s .github/scripts
  )
}

case "${#}:${1:-}" in
  1:workflow-tests)
    if [[ -e .git || -L .git ]]; then
      if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        echo "agent-check.sh: invalid git checkout" >&2
        exit 126
      fi
      node --test .github/scripts/*.test.cjs
      python3 -B -m unittest discover -s .github/scripts
    else
      run_without_git
    fi
    ;;
  *)
    echo "usage: agent-check.sh workflow-tests" >&2
    exit 64
    ;;
esac
