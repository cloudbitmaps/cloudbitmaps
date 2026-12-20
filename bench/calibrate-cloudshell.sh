#!/usr/bin/env bash
# In-region calibration: run this from AWS CloudShell, in the region being measured.
#
# WHY CLOUDSHELL. Latency measured from outside the region is internet transit, not the library: a run from a
# laptop produces a p50 that describes the network. CloudShell sits inside the region, needs no instance to
# provision, and costs nothing.
#
# WHY THE PUBLISHED PACKAGES. This installs @cloudbitmaps/roaring and @cloudbitmaps/s3 from npm into a scratch
# directory and runs the harness against those, not against a build of this checkout. The figures then describe
# what a consumer actually installs, and CloudShell never needs this repository's toolchain. It installs
# @cloudbitmaps/tools of the same release too, whose default prices the run is billed at.
#
# Usage, from a clone of this repository inside CloudShell:
#   CR_CALIBRATE_CONFIRM=yes-spend-money CR_CALIBRATE_MAX_USD=0.05 bash bench/calibrate-cloudshell.sh
#
# Optional: CR_CALIBRATE_EXPECT_ACCOUNT=<12-digit id> refuses to run anywhere else.
#           CR_CALIBRATE_PACKAGE_VERSION=0.11.0 overrides the release measured (default: this clone's version).
#           CR_CALIBRATE_MAX_SOCKETS=64 sets the workload client's socket limit (default 128, the limit the library gives
#           the client it builds; the AWS SDK's own default is 50). A positive integer of at most 1024, refused otherwise.
#           CR_CALIBRATE_REHEARSE=1 runs the same install path against local MinIO, to test this script. Any
#           other value than unset, 0 or 1 is refused.
#           CR_CALIBRATE_CODEC=native|typescript runs the stores of a bundle built from this clone's sources, with the
#           store package's internal codec switch set to that codec, in place of the installed packages' stores. Run it
#           once with each value, from the same clone, to put the two codecs side by side; give each run its own
#           CR_CALIBRATE_RUN_ID. Set CR_CALIBRATE_PACKAGE_VERSION to a published release (the cost model comes from it:
#           this clone's own version is not on npm until it ships). Any other value is refused, before anything is
#           copied or installed.
#           CR_CALIBRATE_SUITE=large runs the large suite (combines on operands of 10^6 to 10^7 ids) in place of the
#           default one, and CR_CALIBRATE_LARGE_READS and CR_CALIBRATE_LARGE_INTOS size it; its evidence is written
#           under bench/calibration/large/. CR_CALIBRATE_SUITE=batch runs the batch suite (one refresh-shaped
#           materializeMany of 1,000 outputs over 100 operands), sized by CR_CALIBRATE_BATCH_SHAPE and
#           CR_CALIBRATE_BATCH_SAMPLES, with CR_CALIBRATE_BATCH_PUBLISH_CONCURRENCY (1 to 1024) setting the call's
#           publishConcurrency, its evidence under bench/calibration/batch/. CR_CALIBRATE_SUITE=multi runs the multi
#           suite (an intersect over 3 to 10 operands), sized by CR_CALIBRATE_MULTI_READS, its evidence under
#           bench/calibration/multi/. CR_CALIBRATE_SUITE=billion runs the billion suite (one segment of a billion ids, in three
#           shapes), sized by CR_CALIBRATE_BILLION_IDS, CR_CALIBRATE_BILLION_SHAPES, CR_CALIBRATE_BILLION_READS and
#           CR_CALIBRATE_BILLION_WIDE_CHUNKS, its evidence under bench/calibration/billion/; it takes 20 to 45 minutes, so keep
#           the CloudShell session active (see bench/README.md). Any other suite name is refused by the harness, before anything is created.
#
# Cleanup, from the same clone, when a session died mid-run and left a bucket behind (CloudShell's /tmp does not survive
# the session, so the packages the harness needs are gone, and a fresh clone has none):
#   CR_CALIBRATE_CLEANUP=<runId> bash bench/calibrate-cloudshell.sh
#   CR_CALIBRATE_CLEANUP=<runId> CR_CALIBRATE_SUITE=batch bash bench/calibrate-cloudshell.sh
# It installs what a run installs, into a scratch folder, and runs `node bench/calibrate-aws.cjs --cleanup <runId>` there,
# with `--suite <name>` when CR_CALIBRATE_SUITE is set: a bucket the batch suite made needs the batch suite's limits to be
# emptied. It deletes only the bucket named for that run, and the harness refuses a bucket holding anything it did not
# write, so it does NOT need CR_CALIBRATE_CONFIRM or CR_CALIBRATE_MAX_USD (a few requests, no workload, and the harness's
# own --cleanup asks for neither); it is the one command in this script that touches real AWS without a spend phrase (a
# rehearsal needs none either, but it touches no cloud account). The id is checked before anything is installed, by a copy of
# the harness's rule (its --cleanup argument check and checkCleanupId, which a test holds equal on a table of ids). A cleanup
# id that is set but empty is refused, not read as a run. CR_CALIBRATE_EXPECT_ACCOUNT and CR_CALIBRATE_REGION are honoured as for a
# run. CR_CALIBRATE_CODEC, CR_CALIBRATE_RUN_ID, CR_CALIBRATE_MAX_SOCKETS and CR_CALIBRATE_REHEARSE=1 belong to a run, or
# (a rehearsal) to local MinIO, and are refused alongside a cleanup rather than silently ignored.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# Only unset, empty, 0 or 1 say which target this is. Anything else, `true` or ` 1` or `yes`, would fall through to the
# run that spends money with a ceiling and a phrase already exported, so it is refused before anything else is read.
refuse_bad_rehearse() {
  case "${CR_CALIBRATE_REHEARSE:-}" in
    '' | 0 | 1) ;;
    *)
      echo "cloudshell: CR_CALIBRATE_REHEARSE must be 1 or unset, not \"${CR_CALIBRATE_REHEARSE}\"" >&2
      exit 2
      ;;
  esac
}
refuse_bad_rehearse

# Only unset, empty, `default`, `large`, `batch`, `multi` or `billion` name a suite. The harness refuses any other, but only once the packages are
# installed, so it is refused here first, and a name it would take is left to it.
refuse_bad_suite() {
  case "${CR_CALIBRATE_SUITE:-}" in
    '' | default | large | batch) ;;
    multi | billion) ;;
    *)
      echo "cloudshell: CR_CALIBRATE_SUITE must be default, large, batch, multi or billion, not \"${CR_CALIBRATE_SUITE}\"" >&2
      exit 2
      ;;
  esac
}
refuse_bad_suite

# Only unset, empty, `native` or `typescript` name a codec. The harness refuses any other, but only after the clone's
# sources are copied and the packages installed, so it is refused here first.
refuse_bad_codec() {
  case "${CR_CALIBRATE_CODEC:-}" in
    '' | native | typescript) ;;
    *)
      echo "cloudshell: CR_CALIBRATE_CODEC must be native or typescript, or unset, not \"${CR_CALIBRATE_CODEC}\"" >&2
      exit 2
      ;;
  esac
}
refuse_bad_codec

# A cleanup removes the bucket of one run. The id is held to the harness's own rule for `--cleanup` (checkCleanupId in
# bench/lib/calibrate-guards.cjs, behind the harness's check that the argument is not missing or the next flag; a test holds
# the two equal): 1 to 44 lowercase letters, digits, dots and hyphens, ending with a letter or digit, not starting with
# two hyphens, no two dots together, and none of the suffixes S3 keeps for its own kinds of bucket. A value that is set but
# empty is refused too, not read as unset: a variable that came out empty after a dead session must not start a run. It is
# refused here so a typo costs seconds, not an install. Settings that belong to a run, or to a rehearsal on local MinIO,
# are refused beside it: the cleanup would ignore them, and a setting ignored is a setting that was meant.
CLEANUP_ID="${CR_CALIBRATE_CLEANUP:-}"
refuse_bad_cleanup() {
  [ -n "${CR_CALIBRATE_CLEANUP+x}" ] || return 0
  # Letters are the ASCII ones whatever the shell's locale: in some collations a range admits accented letters.
  local LC_ALL=C
  local id_rule='^[a-z0-9.-]{0,43}[a-z0-9]$'
  if ! [[ "$CLEANUP_ID" =~ $id_rule ]] || [[ "$CLEANUP_ID" == --* ]] || [[ "$CLEANUP_ID" == *..* ]] ||
    [[ "$CLEANUP_ID" =~ (-s3alias|--ol-s3|\.mrap|--x-s3|--table-s3)$ ]]; then
    echo "cloudshell: CR_CALIBRATE_CLEANUP is \"${CLEANUP_ID}\", which cannot name a calibration bucket: 1 to 44 lowercase letters, digits, dots and hyphens, ending with a letter or digit, not starting with two hyphens, with no two dots together and no suffix S3 reserves" >&2
    exit 2
  fi
  local name
  for name in CR_CALIBRATE_CODEC CR_CALIBRATE_RUN_ID CR_CALIBRATE_MAX_SOCKETS; do
    if [ -n "${!name:-}" ]; then
      echo "cloudshell: ${name} is set, but CR_CALIBRATE_CLEANUP removes a bucket and runs nothing; unset ${name}, or unset CR_CALIBRATE_CLEANUP to run" >&2
      exit 2
    fi
  done
  if [ "${CR_CALIBRATE_REHEARSE:-}" = "1" ]; then
    echo "cloudshell: CR_CALIBRATE_REHEARSE=1 targets local MinIO, and CR_CALIBRATE_CLEANUP removes a bucket in this region; unset one of them (a rehearsal's bucket is removed with node bench/calibrate-aws.cjs --rehearse --cleanup <runId> from a checkout)" >&2
    exit 2
  fi
}
refuse_bad_cleanup

# The workload client's socket limit, by the harness's own rule: digits, 1 to 1024 (beyond a process's usual
# file-descriptor limit, 1,024 on Lambda for one, it cannot be held). Whitespace only is unset. Refused here, before
# anything is installed, and normalised, so the line echoed below is the number the harness will use.
MAX_SOCKETS_ASKED="${CR_CALIBRATE_MAX_SOCKETS:-}"
MAX_SOCKETS_ASKED="${MAX_SOCKETS_ASKED#"${MAX_SOCKETS_ASKED%%[![:space:]]*}"}"
MAX_SOCKETS_ASKED="${MAX_SOCKETS_ASKED%"${MAX_SOCKETS_ASKED##*[![:space:]]}"}"
MAX_SOCKETS_SHOWN="128 (the library's default)"
if [ -n "$MAX_SOCKETS_ASKED" ]; then
  case "$MAX_SOCKETS_ASKED" in
    *[!0-9]*)
      echo "cloudshell: CR_CALIBRATE_MAX_SOCKETS is \"${CR_CALIBRATE_MAX_SOCKETS}\"; expected a positive integer of at most 1024 (more than a process's usual file-descriptor limit, 1,024 on Lambda, cannot be held)" >&2
      exit 2
      ;;
  esac
  MAX_SOCKETS_NUM=$((10#$MAX_SOCKETS_ASKED))
  if [ "$MAX_SOCKETS_NUM" -lt 1 ] || [ "$MAX_SOCKETS_NUM" -gt 1024 ]; then
    echo "cloudshell: CR_CALIBRATE_MAX_SOCKETS is \"${CR_CALIBRATE_MAX_SOCKETS}\"; expected a positive integer of at most 1024 (more than a process's usual file-descriptor limit, 1,024 on Lambda, cannot be held)" >&2
    exit 2
  fi
  MAX_SOCKETS_SHOWN="$MAX_SOCKETS_NUM"
  export CR_CALIBRATE_MAX_SOCKETS="$MAX_SOCKETS_NUM"
fi

# The shell must be IN the region measured: a latency taken from another region is labelled in-region by a floor under
# 30 ms, which a neighbouring region can also make. So the shell's own region, which CloudShell exports, has to exist,
# and a region asked for has to be it.
refuse_foreign_region() {
  if [ -z "${AWS_REGION:-}" ]; then
    echo "cloudshell: this script is for CloudShell, which exports AWS_REGION; it is not set here" >&2
    exit 2
  fi
  if [ -n "${CR_CALIBRATE_REGION:-}" ] && [ "$CR_CALIBRATE_REGION" != "$AWS_REGION" ]; then
    echo "cloudshell: this shell runs in ${AWS_REGION}; open CloudShell in ${CR_CALIBRATE_REGION}" >&2
    exit 2
  fi
}

# The release measured is the one this clone's expectations were written for, so a release cut since cannot change
# what is measured. CR_CALIBRATE_PACKAGE_VERSION overrides it.
default_package_version() {
  sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' packages/roaring/package.json | head -n 1
}
PKG_VERSION="${CR_CALIBRATE_PACKAGE_VERSION:-$(default_package_version)}"
if [ -z "$PKG_VERSION" ]; then
  echo "cloudshell: could not read this clone's version from packages/roaring/package.json" >&2
  exit 2
fi
# What the harness is asked to do, as an array so each word stays one word.
HARNESS_ARGS=(--run)
if [ -n "$CLEANUP_ID" ]; then
  echo "cloudshell: removing the bucket of run ${CLEANUP_ID} with the harness from @cloudbitmaps/roaring and @cloudbitmaps/s3 at ${PKG_VERSION}"
  HARNESS_ARGS=(--cleanup "$CLEANUP_ID")
  # The harness takes the suite from the environment too, but naming it on the command line is what its own hint shows.
  if [ -n "${CR_CALIBRATE_SUITE:-}" ]; then HARNESS_ARGS=(--suite "$CR_CALIBRATE_SUITE" "${HARNESS_ARGS[@]}"); fi
else
  echo "cloudshell: measuring @cloudbitmaps/roaring and @cloudbitmaps/s3 at ${PKG_VERSION}"
  # The harness validates the number and records the limit it read back from the client; this line says what was asked.
  echo "cloudshell: the workload client's socket limit is ${MAX_SOCKETS_SHOWN}"
fi
# Tells the harness it runs from here, so the commands it prints for removing a leftover bucket name this script, which a
# fresh clone can run, and not the harness's own `--cleanup`, which needs the packages this script installs in a scratch folder.
export CR_CALIBRATE_VIA_CLOUDSHELL=1
if [ "${CR_CALIBRATE_REHEARSE:-}" = "1" ]; then
  HARNESS_ARGS=(--rehearse)
else
  refuse_foreign_region
  export CR_CALIBRATE_REGION="${CR_CALIBRATE_REGION:-$AWS_REGION}"
  # Recorded with the results, so the file says which region the shell ran in.
  export CR_CALIBRATE_CLIENT_REGION="$AWS_REGION"
fi
# Which harness ran is part of the result: the numbers mean nothing without the code that produced them. A clone
# with uncommitted edits to the files this script runs is marked -dirty, because the commit alone would name a harness
# that did not run. The packages are not among them: they come from npm.
harness_ref() {
  local ref
  ref="$(git rev-parse --short HEAD 2>/dev/null)" || { echo unknown; return; }
  if [ -n "$(git status --porcelain -- bench/calibrate-aws.cjs bench/calibrate-cloudshell.sh bench/lib/aws-meter.cjs \
    bench/lib/calibrate-guards.cjs bench/lib/codec-engine.cjs bench/lib/calibrate-large-resources.cjs bench/lib/calibrate-large-stages.cjs \
    bench/lib/calibrate-large.cjs bench/lib/batch-counts.cjs bench/lib/calibrate-batch-stages.cjs bench/lib/calibrate-batch.cjs bench/lib/calibrate-process.cjs bench/lib/calibrate-samples.cjs \
    bench/lib/calibrate-multi-stages.cjs bench/lib/calibrate-multi.cjs bench/lib/calibrate-reads.cjs bench/lib/multi-counts.cjs \
    bench/lib/billion-plan.cjs bench/lib/billion-shapes.cjs bench/lib/billion-stop-rule.cjs bench/lib/billion-watch.cjs bench/lib/calibrate-billion-stages.cjs bench/lib/calibrate-billion.cjs \
    bench/lib/calibrate-spread.cjs bench/lib/calibrate-stages.cjs bench/lib/large-counts.cjs \
    bench/lib/range-counts.cjs 2>/dev/null)" ]; then
    ref="${ref}-dirty"
  fi
  echo "$ref"
}
CR_CALIBRATE_HARNESS_REF="$(harness_ref)"
export CR_CALIBRATE_HARNESS_REF

# Evidence is write-once, and the harness cannot see this clone's evidence from the scratch copy it runs in below —
# so a run named after a committed one is refused HERE, before anything is installed or spent. An unset id is
# generated by the harness, with a random suffix no committed run can share.
refuse_committed_run_id() {
  local dir="bench/calibration"
  if [ "${CR_CALIBRATE_SUITE:-}" = "large" ]; then dir="bench/calibration/large"; fi
  if [ "${CR_CALIBRATE_SUITE:-}" = "batch" ]; then dir="bench/calibration/batch"; fi
  if [ "${CR_CALIBRATE_SUITE:-}" = "multi" ]; then dir="bench/calibration/multi"; fi
  if [ "${CR_CALIBRATE_SUITE:-}" = "billion" ]; then dir="bench/calibration/billion"; fi
  if [ -n "${CR_CALIBRATE_RUN_ID:-}" ] && [ -f "${dir}/${CR_CALIBRATE_RUN_ID}.json" ]; then
    echo "cloudshell: ${dir}/${CR_CALIBRATE_RUN_ID}.json is committed evidence — choose another CR_CALIBRATE_RUN_ID, or leave it unset" >&2
    exit 2
  fi
}
refuse_committed_run_id

# The harness runs as a job in a process group of its own (see run_harness), and such a job may write to the terminal
# only while `tostop` is off, as it is by default. With it on, the harness would stop at its first line of output and
# this script would wait on it for ever, so a terminal with `tostop` set is refused before anything is installed.
refuse_tostop() {
  if { stty -a </dev/tty; } 2>/dev/null | grep -Eq '(^|[[:space:]])tostop([[:space:]]|$)'; then
    echo "cloudshell: this terminal has tostop set, which stops a background job at its first line of output — run 'stty -tostop', then try again" >&2
    exit 2
  fi
}
refuse_tostop

# The packages declare Node >= 22.12, and CloudShell's default Node may be older.
node_ok() {
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=12)?0:1)' 2>/dev/null
}
if ! node_ok; then
  echo "cloudshell: installing Node 22 with nvm (the packages require Node >= 22.12)"
  export NVM_DIR="$HOME/.nvm"
  if [ ! -s "$NVM_DIR/nvm.sh" ]; then
    curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash || {
      echo "cloudshell: could not install nvm from GitHub — install Node >= 22.12 by hand, then re-run" >&2
      exit 2
    }
  fi
  # nvm is not written for `set -eu`: sourcing nvm.sh returns 3 while no default Node is installed, which under `set -e`
  # ended this script here without a word. So nvm runs with both off, and what it did is checked by hand.
  set +eu
  # shellcheck source=/dev/null
  . "$NVM_DIR/nvm.sh"
  nvm install 22 >/dev/null && nvm use 22 >/dev/null
  nvm_rc=$?
  set -eu
  if [ "$nvm_rc" -ne 0 ] || ! node_ok; then
    echo "cloudshell: still no Node >= 22.12 (nvm exited ${nvm_rc}) — install it by hand, then re-run" >&2
    exit 2
  fi
fi

WORK="$(mktemp -d)"
# Copy the results out on EVERY exit, including an interrupt: the harness writes them before it stops, and a
# scratch directory deleted with them inside would throw away a run already paid for.
# shellcheck disable=SC2329 # called by the EXIT trap below
finish() {
  # A real run writes its evidence as bench/calibration/<runId>.json, or <runId>.partial.json if it did not finish (the
  # large suite's under bench/calibration/large/);
  # a rehearsal writes a file of its own, so it can never be mistaken for a real run's evidence. Commit a finished
  # run's file at that same path: the large suite's are copied out under the same path in $HOME, since a large run
  # committed beside the default suite's would become the default suite's latest report. Nothing here may abort the
  # trap or overwrite a file already in $HOME. A name that
  # is taken gets this run's copy beside it, stamped, since CloudShell keeps $HOME between sessions and not the
  # scratch directory; a copy that still fails leaves the scratch directory in place and says where.
  set +e
  # A reader that has gone, such as a `tee` a Ctrl-C stopped, must fail an echo here rather than kill the copy.
  trap '' PIPE
  local kept=0
  local tilde='~'
  for f in "$WORK"/bench/calibration/*.json "$WORK"/bench/calibration/large/*.json \
    "$WORK"/bench/calibration/batch/*.json "$WORK"/bench/calibration/multi/*.json "$WORK"/bench/calibration/billion/*.json \
    "$WORK/bench/calibrate-aws-rehearsal.json" "$WORK/bench/calibrate-aws-rehearsal-large.json" \
    "$WORK/bench/calibrate-aws-rehearsal-batch.json" "$WORK/bench/calibrate-aws-rehearsal-multi.json" "$WORK/bench/calibrate-aws-rehearsal-billion.json"; do
    [ -f "$f" ] || continue
    local name dest out
    name="$(basename "$f")"
    out="$HOME"
    case "$f" in
      "$WORK"/bench/calibration/large/*) out="$HOME/bench/calibration/large" ;;
      "$WORK"/bench/calibration/batch/*) out="$HOME/bench/calibration/batch" ;;
      "$WORK"/bench/calibration/multi/*) out="$HOME/bench/calibration/multi" ;;
      "$WORK"/bench/calibration/billion/*) out="$HOME/bench/calibration/billion" ;;
    esac
    dest="$out/$name"
    if [ -e "$dest" ]; then
      # The stamp goes before `.partial.json`, so a copy of a partial file is still one git ignores.
      local stamp
      stamp="$(date -u +%Y%m%dT%H%M%SZ)"
      case "$name" in
        *.partial.json) dest="$out/${name%.partial.json}.$stamp.partial.json" ;;
        *) dest="$out/${name%.json}.$stamp.json" ;;
      esac
      echo "cloudshell: ${out/#$HOME/$tilde}/$name already exists and was left alone" >&2
    fi
    if [ ! -e "$dest" ] && mkdir -p "$out" && cp "$f" "$dest"; then
      if [ "$out" = "$HOME" ]; then
        echo "cloudshell: results at ${dest/#$HOME/$tilde} (Actions → Download file, or cat it)"
      else
        # Download file refused a file under a nested directory: copy it to the home directory first.
        echo "cloudshell: results at ${dest/#$HOME/$tilde} (copy it to the home directory first: cp ${dest/#$HOME/$tilde} ${tilde}/${out##*/}-${dest##*/}, then Actions → Download file on that, or cat it)"
      fi
    else
      echo "cloudshell: could not copy the results — they are at $f" >&2
      kept=1
    fi
  done
  if [ "$kept" -eq 0 ]; then rm -rf "$WORK"; fi
}
trap finish EXIT

# Runs the harness as a job of its own, passes on every signal that would stop this script, and returns only once
# the harness has exited. Were the harness run in the foreground, a SIGTERM or a hang-up would stop the script at
# once, and the exit trap would run while the harness was still tearing down, copy nothing, and delete the scratch
# directory under it. And a SIGTERM to the script alone would never reach the harness, which would go on to run the
# whole paid workload. A process group of its own (`set -m`) means a Ctrl-C reaches the harness once, from here, and
# not a second time from the terminal.
run_harness() {
  # The traps come first: a signal in the moment before the harness has a pid is held, and passed on as soon as it
  # has one, rather than killing this script with the harness left running unwatched.
  HARNESS_PID=''
  PENDING=''
  for sig in INT TERM HUP; do
    # shellcheck disable=SC2064 # the signal is fixed now; the pid is read when the trap fires
    trap "FORWARDED=1; if [ -n \"\$HARNESS_PID\" ]; then kill -s $sig \"\$HARNESS_PID\" 2>/dev/null || true; else PENDING=$sig; fi" "$sig"
  done
  set -m
  (cd "$WORK" && exec "$@") &
  HARNESS_PID=$!
  set +m
  if [ -n "$PENDING" ]; then kill -s "$PENDING" "$HARNESS_PID" 2>/dev/null || true; fi
  local rc=0
  while :; do
    FORWARDED=0
    if wait "$HARNESS_PID"; then rc=0; else rc=$?; fi
    # A signal ends `wait` early, with the harness still stopping: wait for it again.
    if [ "$FORWARDED" -eq 1 ] && kill -0 "$HARNESS_PID" 2>/dev/null; then continue; fi
    break
  done
  # From here the script only copies the results out, and a signal must not cut that short.
  trap '' INT TERM HUP PIPE
  return "$rc"
}

mkdir -p "$WORK/bench/lib"
cp bench/calibrate-aws.cjs "$WORK/bench/"
cp bench/lib/aws-meter.cjs bench/lib/codec-engine.cjs bench/lib/calibrate-guards.cjs bench/lib/calibrate-large-resources.cjs bench/lib/calibrate-large-stages.cjs bench/lib/calibrate-large.cjs bench/lib/batch-counts.cjs bench/lib/calibrate-batch-stages.cjs bench/lib/calibrate-batch.cjs bench/lib/calibrate-process.cjs bench/lib/calibrate-samples.cjs bench/lib/calibrate-spread.cjs bench/lib/calibrate-stages.cjs bench/lib/large-counts.cjs bench/lib/range-counts.cjs bench/lib/calibrate-multi-stages.cjs bench/lib/calibrate-multi.cjs bench/lib/calibrate-reads.cjs bench/lib/multi-counts.cjs bench/lib/billion-plan.cjs bench/lib/billion-shapes.cjs bench/lib/billion-stop-rule.cjs bench/lib/billion-watch.cjs bench/lib/calibrate-billion-stages.cjs bench/lib/calibrate-billion.cjs "$WORK/bench/lib/"
# With a codec named, the stores come from a bundle of this clone's sources (bench/lib/codec-engine.cjs): copy the
# sources the bundle reads, and install the bundler beside them, at the version this clone's lockfile pins.
if [ -n "${CR_CALIBRATE_CODEC:-}" ]; then
  echo "cloudshell: the stores use the ${CR_CALIBRATE_CODEC} codec, bundled from this clone's sources"
  for pkg in core roaring s3; do
    mkdir -p "$WORK/packages/$pkg"
    cp -R "packages/$pkg/src" "packages/$pkg/package.json" "packages/$pkg/tsconfig.json" "$WORK/packages/$pkg/"
  done
  cp tsconfig.base.json "$WORK/"
  # The repository installs no `roaring`: the native comparison takes the version the live check pins, and the folder
  # that holds the native codec's loader, and installs the addon in the scratch folder like the other packages.
  if [ "$CR_CALIBRATE_CODEC" = native ]; then
    ROARING_VERSION="$(node -p "require('./scripts/oracle/live-check-lib.cjs').ROARING_VERSION")"
    mkdir -p "$WORK/scripts"
    cp -R scripts/oracle "$WORK/scripts/oracle"
    export ORACLE_ROARING_FROM="$WORK"
    export NODE_OPTIONS="${NODE_OPTIONS:+${NODE_OPTIONS} }--require=$WORK/scripts/oracle/use-roaring-from.cjs"
  fi
  ESBUILD_VERSION="$(sed -n 's/^[[:space:]]*"esbuild":[[:space:]]*"[^0-9]*\([0-9][^"]*\)".*/\1/p' package.json | head -n 1)"
fi
echo "cloudshell: installing the published packages at ${PKG_VERSION}"
(
  cd "$WORK"
  npm init -y >/dev/null
  # The published packages carry no native code. Only the native comparison needs the oracle's `roaring` addon, at the
  # version this clone's oracle uses, and npm 12 runs its install script (it fetches the binary) only where the project
  # allows it; npm 10 and 11 run it anyway.
  if [ "${CR_CALIBRATE_CODEC:-}" = native ]; then
    node -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync("package.json","utf8"));p.allowScripts={roaring:true};fs.writeFileSync("package.json",JSON.stringify(p,null,2))'
  fi
  npm i --no-audit --no-fund --loglevel=error \
    "@cloudbitmaps/roaring@${PKG_VERSION}" "@cloudbitmaps/s3@${PKG_VERSION}" "@cloudbitmaps/tools@${PKG_VERSION}" \
    @aws-sdk/client-s3 @aws-sdk/client-sts ${CR_CALIBRATE_CODEC:+"esbuild@${ESBUILD_VERSION}"} ${ROARING_VERSION:+"roaring@${ROARING_VERSION}"}
  # Fail here, before anything is created or spent, if the packages did not arrive.
  node -e 'import("@cloudbitmaps/roaring").catch((e)=>{console.error("cloudshell: @cloudbitmaps/roaring does not load: "+e.message.split("\n")[0]);process.exit(2)})'
)

rc=0
run_harness node bench/calibrate-aws.cjs "${HARNESS_ARGS[@]}" || rc=$?
exit "$rc"
