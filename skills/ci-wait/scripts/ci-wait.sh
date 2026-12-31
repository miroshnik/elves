#!/usr/bin/env bash
#
# ci-wait.sh — waiting for the checks of a PR or a commit, or for an Actions run, with visible progress and the full set
# of outcomes. Run from the repository directory (gh resolves {owner}/{repo}), with --repo owner/repo or GH_REPO.
#
#   ci-wait.sh pr <N> | status <sha> | merged <N> | run <id> | issue <N> [options] — the modes and options:
#   ci-wait.sh --help, a mode's — ci-wait.sh <mode> --help (the help() function below).
#
# An Actions run at the SHA that failed without a single job (workflow not parsed, not started) — FAIL with the file path:
# it gives no check-run, and without it the outcome came down to hosting statuses alone. An unfinished run without
# check-runs (queued) — pending: there is a run at the SHA, but it has no checks yet.
# An empty list of checks — pending; PASS counts when a snapshot without pending repeats
# two polls in a row (late-registering checks don't slip through) and there are no fewer checks
# than --expect; a snapshot without pending on the deadline gets its confirming poll past it, at most one
# interval. The first failed check — FAIL right away; --wait-all — FAIL when all have finished.
# --interval is the first interval: it grows with the wait — a tenth of the elapsed time, up to 5 min.
# REST only: the GraphQL quota is shared by all sessions; a REST rate limit — waiting until the reset, and that wait
# doesn't count toward --timeout (up to an hour). A gh failure (also in requests before the first poll) — retry, ERROR
# after five in a row; "not found" — only on 404/422.
#
# Output: stdout — a state line only when the state changes ("<time> +<elapsed> <what>: 3/5 done; waiting: …")
#         and the final line "RESULT: PASS|FAIL|TIMEOUT|ERROR …"; stderr — gh errors and notes (gh's own stderr of a call
#         that succeeded — not shown, see api).
# Exit:  0 PASS · 1 FAIL · 2 TIMEOUT · 3 ERROR or a wrong call. The outcome is the exit code.
set -uo pipefail

# help [mode]: the mode's synopsis, what it does, the exit codes and examples, otherwise the overview: under each mode's
# synopsis — the first sentence of its help, as overviewEntry of skills/github/scripts/command.ts
# (tests/standards/scripts/cli-help). printf is a builtin — help runs no commands. The overview takes a mode's help by command
# substitution, not a pipeline (#495): `help "$m" | { read -r line; … }` — the reader leaves after one line, bash writes
# stdout line by line, and the writer got SIGPIPE under load; with pipefail the last mode's 141 broke the && chain, and the
# tail was lost
help() {
  local m text about nl=$'\n' exits="Exit codes: 0 — PASS, 1 — FAIL, 2 — TIMEOUT, 3 — ERROR or a wrong call."
  case "${1:-}" in
    pr) printf '%s\n' \
      "ci-wait pr <N> [--repo owner/repo] [--interval 30] [--timeout 1800] [--expect 0] [--wait-all]" "" \
      "Waits for all checks of a PR's last commit. These are the checks at the commit, the checks that the base branch" \
      "requires, and a run of every workflow that this PR starts by its on: section (reading the workflows needs bun)." \
      "A conflict with the base branch is an ERROR, because CI doesn't start on such a PR. The next poll has to confirm it:" \
      "right after a push GitHub still reports the conflict of the previous commit." \
      "$exits" "" "Examples:" "  ci-wait pr 57" "  ci-wait pr 57 --repo octo/app --timeout 3600 --wait-all" ;;
    status) printf '%s\n' \
      "ci-wait status <sha> [--repo owner/repo] [--context <name>] [--interval 20] [--timeout 1200] [--expect 0] [--wait-all]" "" \
      "Waits for all checks of a commit: check runs of GitHub Actions and commit statuses of the hosting and other services." \
      "Give the full SHA." \
      "$exits" "" "Examples:" "  ci-wait status \"\$(git rev-parse HEAD)\"" "  ci-wait status \"\$(git rev-parse HEAD)\" --context Vercel --timeout 600" ;;
    merged) printf '%s\n' \
      "ci-wait merged <N> [--repo owner/repo] [--context <name>] [--interval 20] [--timeout 1200] [--expect 0] [--wait-all]" "" \
      "Waits for all checks of the commit that a merged PR became, such as the deploy. The command finds the commit by the" \
      "PR's number. A PR that isn't merged is an ERROR." \
      "$exits" "" "Examples:" "  ci-wait merged 57" "  ci-wait merged 57 --context Vercel" ;;
    run) printf '%s\n' \
      "ci-wait run <id> [--repo owner/repo] [--interval 30] [--timeout 1800]" "" \
      "Waits for one run of GitHub Actions by its id. The run may have been started by gh workflow run, whose output ends with" \
      "the id, by a schedule, or again by gh run rerun: the latest attempt counts. A run that didn't succeed is a FAIL with" \
      "the names of the failed jobs, a run that doesn't exist is an ERROR. For the CI of a PR use ci-wait pr, because one run" \
      "isn't all its checks." \
      "$exits" "" "Examples:" "  ci-wait run 1234567890" "  ci-wait run 1234567890 --timeout 3600" ;;
    issue) printf '%s\n' \
      "ci-wait issue <N> [--repo owner/repo] [--interval 60] [--timeout 7200]" "" \
      "Waits until an issue is closed. This is for the bug that broke the default branch: github pr premerge names it when a" \
      "merge has to wait. An issue that doesn't exist is an ERROR." \
      "Exit codes: 0 — PASS, 2 — TIMEOUT, 3 — ERROR or a wrong call." "" "Examples:" "  ci-wait issue 61" ;;
    *) printf '%s\n' "ci-wait — waits for CI and deploys, shows the progress and ends with one of four results" ""
      for m in pr status merged run issue; do
        text=$(help "$m"); about=${text#*"$nl$nl"}; about=${about%%.[[:space:]]*}
        printf '  %s\n      %s.\n' "${text%%"$nl"*}" "${about//"$nl"/ }"
      done
      printf '%s\n' "" "Options:" \
        "  --repo       The repository; without it GH_REPO or that of the current directory." \
        "  --interval   Seconds before the second poll. The pauses grow with the wait, up to 5 minutes." \
        "  --timeout    Seconds to wait at most; after that the result is TIMEOUT." \
        "  --expect     The fewest checks there must be for a PASS. Without any check there is never a PASS." \
        "  --context    Waits only for the check with this name." \
        "  --wait-all   Reports a FAIL when all checks have finished, not at the first failed one." \
        "" "The result is the exit code and the last line of stdout, RESULT: …:" \
        "  PASS (0)      Everything is green, or the issue is closed." \
        "  FAIL (1)      A check failed; the line names it." \
        "  TIMEOUT (2)   The time ran out." \
        "  ERROR (3)     The PR has a conflict or isn't merged, GitHub doesn't answer, or the call is wrong." \
        "Until then stdout gets a line each time the state changes. Errors of gh go to stderr." \
        "" "ci-wait <command> --help — more about it, with examples" ;;
  esac
}
usage() { help "${mode:-}" >&2; exit 3; }

for arg in "$@"; do
  case "$arg" in --help|-h) help "${1:-}"; exit 0 ;; esac
done

call=("$@")
mode=${1:-}; target=${2:-}
[ -n "$mode" ] && [ -n "$target" ] || usage
shift 2
interval=""; timeout=""; expect=0; context=""; wait_all=""
while [ $# -gt 0 ]; do
  case "$1" in
    --interval) interval=$2; shift 2 ;;
    --timeout)  timeout=$2;  shift 2 ;;
    --expect)   expect=$2;   shift 2 ;;
    --context)  context=$2;  shift 2 ;;
    --wait-all) wait_all=1;  shift ;;
    # the repository for gh, as --repo of the github scripts (#514): gh api resolves {owner}/{repo} from GH_REPO
    --repo) [[ "${2:-}" == [!-]*/?* ]] || { echo "--repo expects owner/repo, got: ${2:-}" >&2; usage; }
            export GH_REPO=$2; shift 2 ;;
    *) echo "unknown arg: $1" >&2; usage ;;
  esac
done
ts() { date +%H:%M:%S; }
finish() { echo "RESULT: $1"; exit "$2"; }
rate_limited() { grep -qi 'rate limit' <<<"$1"; }
# gh in the Claude Code sandbox fails on TLS (x509: OSStatus -26276), every poll the same (#868): ERROR at once with the
# whole command to run outside it — a copy of skills/github/scripts/command.ts (tests/standards/scripts/gh-sandbox)
sandbox_refusal() {
  local re=$'(x509:[^\n]*|OSStatus[^\n]*)' self
  [[ "$1" =~ $re ]] || return 1
  self="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
  printf "gh doesn't work in the Claude Code sandbox (%s) — run the whole command outside it, a separate call with dangerouslyDisableSandbox: bash%s" \
    "${BASH_REMATCH[1]}" "$(printf ' %q' "$self" "${call[@]}")"
}

# api <path> [gh api options]: the response on stdout; code 1 — a gh failure, its stderr text instead (HTTP 404, a rate
# limit, x509 — what absent, rate_limited and sandbox_refusal read). gh's stderr stays apart from the response (#887):
# gh 2.105 prints to the stderr of every `gh api …/pulls/<N>` that succeeded a hint about `gh event listen`, the response
# has no final newline, and `2>&1` stuck the hint to the JSON on the same line — every jq over the PR printed «parse
# error: Invalid numeric literal», three per poll. The stderr of a call that succeeded isn't shown: the hint is about
# polling, not the checks, and its nine lines on every poll buried the state lines. A response that isn't one JSON
# value — code 1 naming the call and the response's start: one poll-error line, not a jq error on every poll.
gh_err=$(mktemp "${TMPDIR:-/tmp}/ci-wait.XXXXXX") || finish "ERROR mktemp failed" 3
trap 'rm -f "$gh_err"' EXIT
api() {
  local body start
  if ! body=$(gh api "$@" 2>"$gh_err"); then
    if [ -s "$gh_err" ]; then cat "$gh_err"; else printf '%s' "$body"; fi
    return 1
  fi
  if ! jq -en '[inputs] | length == 1' <<<"$body" >/dev/null 2>&1; then
    start=${body:0:120}
    printf 'response of gh api %s is not JSON: %s' "$1" "${start//$'\n'/ }"
    return 1
  fi
  printf '%s' "$body"
}

# checks <sha>: the commit's checks into $out — a JSON array {name, bucket}; bucket as in `gh pr checks`:
# pending | pass | fail | cancel | skipping; paths of the workflows that produced a run at the SHA — into $ran. Code 1 — a gh
# error, the text in $out.
# The API already reduces statuses to the latest per context, but not check-runs: the SHA holds check-runs of all
# runs (one cancelled by a new push when the head went back to an earlier commit; a job rerun) — CHECK_STATES below
# reads them. An Actions run that failed without jobs gives no check-run: the workflow wasn't parsed (the run's name is
# the file path) or didn't start (its check suite has no check-runs); such a run is a failed check with the file path
# and a link. An unfinished run without check-runs (queued) — pending with the path: there is a run at the SHA, and
# without this line the outcome came down to hosting statuses (#360).
# The state of each check-run name (jq check_states over REST check-runs): no conclusion — pending, whatever the status
# (GitHub may leave a finished job in_progress with its conclusion set, #931); success — pass;
# neutral, skipped — skipping; cancelled — cancel; any other conclusion — fail (jq check_state, a run's jobs by it too).
# Reruns of one name — the last check-run of each app (the id grows with creation), not the best one and not the order of
# the response; several apps — the worst of their states. A copy — in the github skill (checkStates: task show, project check): both answer by one table,
# tests/standards/scripts/check-run-state.
CHECK_STATES='def check_state:
  if .conclusion == null then "pending"
  elif .conclusion == "success" then "pass"
  elif .conclusion == "neutral" or .conclusion == "skipped" then "skipping"
  elif .conclusion == "cancelled" then "cancel"
  else "fail" end;
def check_states:
  group_by([.name, .app.id]) | map(max_by(.id)) | map({ name, bucket: check_state })
  | group_by(.name) | map(min_by(.bucket as $b | ["fail", "cancel", "pending", "skipping", "pass"] | index($b)));'
ran='[]'
# checks <sha> <branch> — the checks of that branch's runs only (merged: the PR's base, #732): an Actions run of another
# branch on the same SHA (a batch branch pushed at the tip of main, its run cancelled by the next push) and its
# check-runs aren't the branch's checks. A run without head_branch and checks of other apps — counted.
checks() {
  local statuses runs wruns
  statuses=$(api "repos/{owner}/{repo}/commits/$1/status") || { out=$statuses; return 1; }
  runs=$(api "repos/{owner}/{repo}/commits/$1/check-runs?per_page=100") || { out=$runs; return 1; }
  wruns=$(api "repos/{owner}/{repo}/actions/runs?head_sha=$1&per_page=100") || { out=$wruns; return 1; }
  wruns=$(jq -c --arg b "${2:-}" '(.workflow_runs // []) as $all
    | [$all[] | select($b != "" and .head_branch != null and .head_branch != $b)] as $other
    | .workflow_runs = ($all - $other) | .foreign = [$other[].check_suite_id]' <<<"$wruns")
  runs=$(jq -c --argjson w "$wruns" '.check_runs = [(.check_runs // [])[] | select(.check_suite.id as $id | $w.foreign | index($id) | not)]' <<<"$runs")
  ran=$(jq -c '[(.workflow_runs // [])[].path] | unique' <<<"$wruns")
  out=$(jq -n --argjson s "$statuses" --argjson r "$runs" --argjson w "$wruns" --arg ctx "$context" "$CHECK_STATES"'
    [ $s.statuses[] | { name: .context,
        bucket: (if .state == "success" then "pass" elif .state == "pending" then "pending" else "fail" end) } ]
    + ($r.check_runs | check_states)
    + [ [$r.check_runs[].check_suite.id] as $suites
        | ($w.workflow_runs // []) | group_by([.path, .event]) | map(max_by(.id)) | .[]
        | (.check_suite_id as $id | any($suites[]; . == $id) | not) as $nojobs
        | if .status != "completed" then
            select($nojobs) | { name: "workflow \(.status): \(.path) \(.html_url)", bucket: "pending" }
          else
            select((.conclusion == "failure" or .conclusion == "startup_failure") and (.name == .path or $nojobs))
            | { name: "workflow \(if .name == .path then "not parsed" else "failed without jobs" end): \(.path) \(.html_url)",
                bucket: "fail" }
          end ]
    | if $ctx != "" then map(select(.name == $ctx)) else . end' 2>&1) || return 1
}

# required: names of the base branch's required checks — a ruleset and classic protection. No rules
# or no right to read them (a private repo on Free answers 403, no branch — 404) — no required checks;
# a rate limit or another failure — code 1, like a poll error: a one-off failure must not erase the required checks.
required='[]'; required_loaded=""
absent() { [[ "$1" == *"HTTP 403"* || "$1" == *"HTTP 404"* ]] && ! rate_limited "$1"; }
load_required() {
  local rules branch
  rules=$(api "repos/{owner}/{repo}/rules/branches/$1") || { absent "$rules" || { out=$rules; return 1; }; rules='[]'; }
  branch=$(api "repos/{owner}/{repo}/branches/$1") || { absent "$branch" || { out=$branch; return 1; }; branch='{}'; }
  required=$(jq -nc --argjson r "$rules" --argjson b "$branch" '
    [ ($r | arrays | .[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context),
      ($b | objects | .protection.required_status_checks // {} | select(.enforcement_level != "off") | (.contexts // [])[]) ]
    | unique' 2>/dev/null) || required='[]'
  required_loaded=1
  [ "$required" != '[]' ] && echo "$(ts) required on $1: $(jq -r 'join(", ")' <<<"$required")" >&2
  return 0
}

# Whether a workflow gets a run on a PR into $base, by its `on:` (jq pr_run($base) over the value of `on:`): "yes", "no"
# or "unknown" — not decidable without the PR's diff and event. `pull_request` as a string, in an array, a key with
# filters or null; `pull_request_target` runs in the base — "no". The branch filter goes first: a base it filters out
# gets no run whatever the diff. Its patterns — GitHub's filter pattern cheat sheet: in order, `!` at the start drops
# what the earlier ones took, a later pattern takes it back; `*` — anything but `/`, `**` — anything, `?`, `+` and `[…]`
# — as in a regex; a pattern that isn't one takes nothing. Then a paths filter and `types` without `synchronize` —
# "unknown". A copy — in the installer (prRun, bin/elves.ts: check of a batch project): both answer by one table,
# tests/standards/scripts/pr-workflow-run.
PR_RUN='def pr_run($base):
  def list: if type == "array" then . else [.] end;
  def takes: reduce (.[] | strings) as $p (false;
    ($p | startswith("!")) as $neg
    | ("^" + ($p | if $neg then .[1:] else . end
               | gsub("(?<c>[.^$(){}|\\\\])"; "\\\(.c)")
               | gsub("(?<s>\\*\\*?)"; if .s == "**" then ".*" else "[^/]*" end)) + "$") as $re
    | if (try ($base | test($re)) catch false) then ($neg | not) else . end);
  (if type == "string" or type == "array" then (if list | any(.[]; . == "pull_request") then {} else null end)
   elif type == "object" and has("pull_request") then (.pull_request | if . == null then {} else . end)
   else null end)
  | if . == null then "no"
    elif type != "object" then "unknown"
    elif (if has("branches") then (.branches | list | takes | not)
          else has("branches-ignore") and (.["branches-ignore"] | list | takes) end) then "no"
    elif has("paths") or has("paths-ignore") then "unknown"
    elif has("types") and (.types | list | any(.[]; . == "synchronize") | not) then "unknown"
    else "yes" end;'

# expected: paths of the workflows that should produce a run at the head on a PR event — by the `on:` of their files at
# its SHA (#356). We wait for a "yes" of PR_RUN — `pull_request` without filters or with branches that let the base in,
# negation decided by the order of the patterns (#657: not waiting for it was a PASS before the run); a "no" and an
# "unknown" (a path filter, `types` without `synchronize`) — we don't wait: a false TIMEOUT is worse. A file that doesn't
# parse — we wait: a "dummy" run will give FAIL, and a PR from a fork has none at all. Active workflows only.
expected='[]'; expected_for=""; workflows=""
pr_expects() {  # stdin — a workflow as JSON (null — not parsed); code 0 — wait for its run on a PR into branch $1
  jq -e --arg base "$1" "$PR_RUN"'
    if type != "object" then true else .on | pr_run($base) == "yes" end' >/dev/null
}
load_expected() {  # <sha> <base>
  local list path raw doc exp='[]'
  if [ -z "$workflows" ]; then
    list=$(api "repos/{owner}/{repo}/actions/workflows?per_page=100") || { absent "$list" || { out=$list; return 1; }; list='{}'; }
    workflows=$(jq -c '[(.workflows // [])[] | select(.state == "active" and (.path | startswith(".github/workflows/"))) | .path]' <<<"$list")
  fi
  if [ "$workflows" != '[]' ] && ! command -v bun >/dev/null; then
    echo "$(ts) bun not found — workflows due on PR are not checked" >&2; workflows='[]'
  fi
  while IFS= read -r path; do
    [ -n "$path" ] || continue
    raw=$(api "repos/{owner}/{repo}/contents/$path?ref=$1") || { [[ "$raw" == *"HTTP 404"* ]] && continue; out=$raw; return 1; }
    # not parsed — null; bun itself failing is a poll error, not "not parsed": retry
    doc=$(jq -r '.content // "" | gsub("\n"; "") | @base64d' <<<"$raw" | bun -e '
      const t = await Bun.stdin.text();
      let d = null; try { d = Bun.YAML.parse(t) ?? null } catch {}
      process.stdout.write(JSON.stringify(d))') || { out="bun failed on $path"; return 1; }
    pr_expects "$2" <<<"$doc" && exp=$(jq -c --arg p "$path" '. + [$p]' <<<"$exp")
  done < <(jq -r '.[]' <<<"$workflows")
  expected=$exp; expected_for=$1
  [ "$expected" != '[]' ] && echo "$(ts) workflows due on PR: $(jq -r 'join(", ")' <<<"$expected")" >&2
  return 0
}

# poll: checks into $out (see checks). Code 1 — a gh error, 2 — waiting is pointless (ERROR); the text in $out.
case "$mode" in
  pr)
    [[ "$target" =~ ^[0-9]+$ ]] || finish "ERROR PR number expected, got: $target" 3
    : "${interval:=30}" "${timeout:=1800}"
    label="pr#$target"; conflict_head=""
    poll() {
      local pull base mergeable
      pull=$(api "repos/{owner}/{repo}/pulls/$target") || {
        out=$pull; [[ "$pull" == *"HTTP 404"* ]] && { out="PR #$target not found: $pull"; return 2; }; return 1; }
      base=$(jq -r .base.ref <<<"$pull")
      # the head — on every poll: a new push changes the SHA, we must wait for the checks of the current one
      head_sha=$(jq -r .head.sha <<<"$pull")
      label="pr#$target@${head_sha:0:7}"
      # GitHub computes mergeable in the background: null — doesn't know yet, false — a conflict, there is no
      # merge-ref, and workflows on pull_request won't start at all. Right after a push it still gives the false of the
      # previous head, whose conflict was the reason for the rebase (#472): a conflict is the current head's only when
      # the next poll of the same head repeats it; until then — pending, not a PASS
      mergeable=$(jq -r .mergeable <<<"$pull")
      if [ "$mergeable" == false ] && [ "$conflict_head" == "$head_sha" ]; then
        out="conflict with base $base — CI will not run; rebase onto origin/$base"; return 2
      fi
      [ "$mergeable" == false ] && conflict_head=$head_sha || conflict_head=""
      [ -n "$required_loaded" ] || load_required "$base" || return 1
      [ "$expected_for" == "$head_sha" ] || load_expected "$head_sha" "$base" || return 1
      checks "$head_sha" || return 1
      [ -z "$conflict_head" ] || out=$(jq -c --arg n "conflict with base $base: rechecking" '. + [{ name: $n, bucket: "pending" }]' <<<"$out")
    }
    ;;
  status)
    [[ "$target" =~ ^[0-9a-f]{40}$ ]] || finish "ERROR sha must be full 40-hex (take it from git: git rev-parse origin/main)" 3
    : "${interval:=20}" "${timeout:=1200}"
    label="${context:-commit}@${target:0:7}"; commit_found=""
    poll() {
      local commit
      # for a nonexistent SHA the API silently returns an empty status — the commit is checked before the checks. "Not
      # found" — only 422 "No commit found" or 404; another failure is a poll error: a one-off API failure is not an outcome
      if [ -z "$commit_found" ]; then
        commit=$(api "repos/{owner}/{repo}/commits/$target" --jq '{sha}') || {
          out=$commit; [[ "$commit" == *"HTTP 422"* || "$commit" == *"HTTP 404"* ]] && { out="commit $target not found in repository: $commit"; return 2; }; return 1; }
        commit_found=1
      fi
      checks "$target"
    }
    ;;
  merged)
    [[ "$target" =~ ^[0-9]+$ ]] || finish "ERROR PR number expected, got: $target" 3
    : "${interval:=20}" "${timeout:=1200}"
    label="merge#$target"; merge_sha=""; merge_base=""
    poll() {
      local pull
      if [ -z "$merge_sha" ]; then
        pull=$(api "repos/{owner}/{repo}/pulls/$target") || {
          out=$pull; [[ "$pull" == *"HTTP 404"* ]] && { out="PR #$target not found: $pull"; return 2; }; return 1; }
        [ "$(jq -r .merged <<<"$pull")" == true ] || { out="PR #$target not merged (state $(jq -r .state <<<"$pull")) — nothing to wait for"; return 2; }
        # the SHA of our own merge — from the PR: with parallel merges git rev-parse origin/main returns someone else's commit
        merge_sha=$(jq -r .merge_commit_sha <<<"$pull")
        merge_base=$(jq -r .base.ref <<<"$pull")
        label="${context:-merge#$target}@${merge_sha:0:7}"
      fi
      checks "$merge_sha" "$merge_base"
    }
    ;;
  run)
    [[ "$target" =~ ^[0-9]+$ ]] || finish "ERROR run id expected, got: $target" 3
    : "${interval:=30}" "${timeout:=1800}"
    # the outcome is the run's conclusion, not the first failed job's: a job with continue-on-error fails in a run that
    # succeeds, and a run can't be re-run until it has finished
    wait_all=1
    label="run#$target"
    poll() {
      local run jobs attempt
      run=$(api "repos/{owner}/{repo}/actions/runs/$target") || {
        out=$run; [[ "$run" == *"HTTP 404"* ]] && { out="run $target not found: $run"; return 2; }; return 1; }
      # the API answers with the run's latest attempt, and the jobs are its jobs. Right after gh run rerun it may still be
      # the previous one: no outcome comes from one poll — the loop below waits for the next one to repeat it
      attempt=$(jq -r '.run_attempt // 1' <<<"$run")
      [ "$attempt" -gt 1 ] && label="run#$target attempt $attempt"
      jobs=$(api "repos/{owner}/{repo}/actions/runs/$target/jobs?per_page=100") || { out=$jobs; return 1; }
      # the run itself — an item where its jobs don't tell its state: it goes on with no job pending (the next ones wait
      # for `needs` and aren't in the list yet), it ended without a failed job, or not by a failure
      out=$(jq -n --argjson r "$run" --argjson j "$jobs" "$CHECK_STATES"'
        [($j.jobs // [])[] | { name, bucket: check_state }] as $jobs
        | ($jobs | map(select(.bucket != "pending"))) as $done
        | if $r.conclusion == null then
            $jobs + (if $jobs == $done then [{ name: "run \($r.status)", bucket: "pending" }] else [] end)
          elif $r.conclusion == "success" then
            if $done == [] then [{ name: "run", bucket: "pass" }] else $done | map(.bucket = "pass") end
          elif $r.conclusion == "failure" and any($done[]; .bucket == "fail") then $done
          else [{ name: "run \($r.conclusion): \($r.html_url)", bucket: "fail" }] + $done end' 2>&1) || return 1
    }
    ;;
  issue)
    [[ "$target" =~ ^[0-9]+$ ]] || finish "ERROR issue number expected, got: $target" 3
    : "${interval:=60}" "${timeout:=7200}"
    label="issue#$target"
    poll() {
      local issue
      issue=$(api "repos/{owner}/{repo}/issues/$target") || {
        out=$issue; [[ "$issue" == *"HTTP 404"* ]] && { out="issue #$target not found: $issue"; return 2; }; return 1; }
      # closed — the outcome is known right away: a repeated poll, as for checks, is needed for late-registering checks, not for an issue
      [ "$(jq -r .state <<<"$issue")" == closed ] && finish "PASS issue #$target closed ($(jq -r '.state_reason // "closed"' <<<"$issue"))" 0
      out=$(jq -nc --arg n "issue #$target" '[{ name: $n, bucket: "pending" }]')
    }
    ;;
  *) usage ;;
esac

# rate_limit_wait: seconds until the core quota resets; a secondary limit (the quota isn't exhausted) — a minute
rate_limit_wait() {
  local core w=60
  core=$(gh api rate_limit 2>/dev/null | jq -c .resources.core 2>/dev/null)
  if [ "$(jq -r .remaining <<<"$core" 2>/dev/null)" == 0 ]; then
    w=$(( $(jq -r .reset <<<"$core") - $(date +%s) + 1 ))
  fi
  [ "$w" -lt "$interval" ] && w=$interval
  echo "$w"
}

# state <max>: the last poll's checks ($out) in words — how many are done and what we wait for: pending ones, required
# ones not registered yet, workflows due on the PR without a run at the head; failed ones (--wait-all). A list longer
# than <max> names is cut ("+N more"), 0 — the whole list.
state() {
  jq -r --argjson req "$required" --argjson due "$expected" --argjson ran "$ran" --argjson max "$1" '
    def names: sort | if $max > 0 and length > $max then .[:$max] + ["+\(length - $max) more"] else . end | join(", ");
    map(select(.bucket == "pending") | .name) as $wait
    | [ if length == 0 then "no checks yet" else "\(length - ($wait | length))/\(length) done" end,
        ($wait | select(. != []) | "waiting: \(names)"),
        ($req - map(.name) | select(. != []) | "missing required: \(names)"),
        ($due - $ran | select(. != []) | "no run of workflow: \(names)"),
        (map(select(.bucket == "fail" or .bucket == "cancel") | .name) | select(. != []) | "failed: \(names)") ]
    | join("; ")' <<<"$out"
}

# dur <seconds>: 45s, 3m05s, 1h20m
dur() {
  if [ "$1" -lt 60 ]; then echo "${1}s"
  elif [ "$1" -lt 3600 ]; then printf '%dm%02ds\n' $(($1 / 60)) $(($1 % 60))
  else printf '%dh%02dm\n' $(($1 / 3600)) $(($1 % 3600 / 60)); fi
}

# say <state>: a state line — only when it differs from the previous one: the output file of a background wait shows
# what we wait for and since when, not a heartbeat per poll (#432)
said=""
say() {
  [ "$label: $1" == "$said" ] && return
  said="$label: $1"
  echo "$(ts) +$(dur $(( $(date +%s) - start ))) $label: $1"
}

start=$(date +%s); deadline=$(( start + timeout ))
prev_terminal=""; errors=0; quota_wait=0; full="no checks yet"
while :; do
  poll; rc=$?
  # the interval grows with the wait — a tenth of the elapsed time, up to 5 min: a long deploy is polled several times
  # less often, the REST quota shared by parallel sessions lasts, and the outcome comes at most a tenth of the wait late
  nap=$(( ($(date +%s) - start) / 10 )); [ "$nap" -gt 300 ] && nap=300; [ "$nap" -lt "$interval" ] && nap=$interval
  if [ "$rc" -eq 0 ]; then
    errors=0
    snapshot=$(printf '%s' "$out" | jq -r 'sort_by(.name) | .[] | "\(.name)\t\(.bucket)"')
    total=$(printf '%s' "$out" | jq 'length')
    pending=$(printf '%s' "$out" | jq '[.[] | select(.bucket=="pending")] | length')
    failed=$(printf '%s' "$out" | jq -r '[.[] | select(.bucket=="fail" or .bucket=="cancel") | .name] | join(", ")')
    missing=$(printf '%s' "$out" | jq -r --argjson req "$required" '$req - map(.name) | join(", ")')
    # a workflow that by its `on:` fires on the PR but produced no run at the head is not final, like a required check
    unrun=$(jq -rn --argjson e "$expected" --argjson r "$ran" '$e - $r | join(", ")')
    full=$(state 0)
    say "$(state 5)"
    # a failed check — the outcome is known: long checks alongside it (a preview deploy) won't change it
    [ -n "$failed" ] && [ -z "$wait_all" ] && finish "FAIL $failed" 1
    if [ "$total" -gt 0 ] && [ "$total" -ge "$expect" ] && [ "$pending" -eq 0 ] && [ -z "$missing" ] && [ -z "$unrun" ]; then
      if [ "$snapshot" == "$prev_terminal" ]; then
        [ -n "$failed" ] && finish "FAIL $failed" 1
        finish "PASS ($total checks)" 0
      fi
      prev_terminal=$snapshot
      # the confirming poll — at the first interval: everything has finished, a grown interval would only delay PASS
      nap=$interval
    else
      prev_terminal=""
    fi
  elif [ "$rc" -eq 2 ]; then
    finish "ERROR $out" 3
  elif refusal=$(sandbox_refusal "$out"); then
    finish "ERROR $refusal" 3
  elif rate_limited "$out"; then
    # a rate limit is not a call error: the checks go on by themselves, we wait for the quota. That wait doesn't count
    # toward --timeout — the quota resets within an hour, and a reset 40 min away under a 30 min timeout gave TIMEOUT
    # without a single poll after it; at most an hour in total, so a limit that never lifts still ends the wait
    nap=$(rate_limit_wait)
    extra=$nap; [ $((quota_wait + extra)) -gt 3600 ] && extra=$((3600 - quota_wait))
    quota_wait=$((quota_wait + extra)); deadline=$((deadline + extra))
    say "API rate limit — next poll in $(dur "$nap")"
  else
    errors=$((errors + 1))
    echo "$(ts) $label: gh error ($errors): ${out:0:200}" >&2
    [ "$errors" -ge 5 ] && finish "ERROR gh: ${out:0:200}" 3
  fi
  # the deadline doesn't take away an outcome already seen (#627): the last poll lands on the deadline (the nap is cut to
  # it), and a snapshot without pending there awaited its confirming poll — TIMEOUT at "N/N done". Such a snapshot gets
  # its confirming poll at the first interval, past the deadline too, but at most one interval past it
  limit=$deadline; [ -n "$prev_terminal" ] && limit=$((deadline + interval))
  now=$(date +%s)
  [ "$now" -ge "$limit" ] && finish "TIMEOUT after $(dur $((now - start))) ($full)" 2
  [ "$nap" -gt $((limit - now)) ] && nap=$((limit - now))
  sleep "$nap"
done
