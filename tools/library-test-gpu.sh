#!/usr/bin/env bash
# Library test, 3D tier on another machine with a graphics card (Linux, NVIDIA and/or Intel/AMD),
# reached over SSH. Copies the app, the library and the fast tier's report folder there, starts the
# server with an empty save folder, runs tools/library-test-3d.mjs once per GPU and copies the
# results back into the report folder.
#
#   tools/library-test-gpu.sh <user@host> <library> <fast report dir> [nvidia|intel|both] [--only text]
#
# On the remote machine everything lives in ~/overscanned-test (no sudo): node/ (a Node runtime),
# tools/node_modules/playwright, app/, library/, reports/. Chrome must be installed there.
set -euo pipefail
host=$1 library=$2 report=$3 which=${4:-both}
shift 3; [ $# -gt 0 ] && shift
extra=("$@")
repo=$(cd "$(dirname "$0")/.." && pwd)
name=$(basename "$report")
R='~/overscanned-test'

ssh -o BatchMode=yes "$host" "mkdir -p $R/app $R/library $R/reports"
rsync -a --delete --exclude .git --exclude dist --exclude build --exclude node_modules --exclude 'roms/*' --exclude saves --exclude certs "$repo/" "$host:overscanned-test/app/"
rsync -a --delete "$library/" "$host:overscanned-test/library/"
rsync -a "$report/" "$host:overscanned-test/reports/$name/"

status=0
# (ssh joins its arguments into one command line for the remote shell: quote each)
ssh -o BatchMode=yes "$host" bash -s -- "$(printf '%q ' "$name" "$which" "${extra[@]}")" <<'REMOTE' || status=$?
set -euo pipefail
name=$1 which=$2; shift 2
cd ~/overscanned-test
export PATH=$PWD/node/bin:$PATH NODE_PATH=$PWD/tools/node_modules
saves=$(mktemp -d)
port=$(node -e 'const s=require("net").createServer().listen(0,()=>{console.log(s.address().port);s.close()})')
PORT=$port TLS=0 HOST_PADS=0 REDIRECT_LAN_HTTP=0 ROM_DIR=$PWD/library SAVE_DIR=$saves WEB_ROOT=$PWD/app/web/public \
  node app/server/server.mjs > reports/$name/server-3d.log 2>&1 &
server=$!
trap 'kill $server 2>/dev/null; rm -rf "$saves"' EXIT
for i in $(seq 50); do curl -fs "http://127.0.0.1:$port/api/info" >/dev/null && break; sleep 0.2; done
status=0
if [ "$which" = nvidia ] || [ "$which" = both ]; then
  __NV_PRIME_RENDER_OFFLOAD=1 __EGL_VENDOR_LIBRARY_FILENAMES=/usr/share/glvnd/egl_vendor.d/10_nvidia.json CHROME_FLAGS=--use-angle=gl-egl \
    node app/tools/library-test-3d.mjs reports/$name --url "http://127.0.0.1:$port/" --gpu nvidia "$@" || status=$?
fi
if [ "$which" = intel ] || [ "$which" = both ]; then
  __EGL_VENDOR_LIBRARY_FILENAMES=/usr/share/glvnd/egl_vendor.d/50_mesa.json CHROME_FLAGS=--use-angle=gl-egl \
    node app/tools/library-test-3d.mjs reports/$name --url "http://127.0.0.1:$port/" --gpu intel --no-shots "$@" || status=$?
fi
exit $status
REMOTE
rsync -a "$host:overscanned-test/reports/$name/" "$report/"
exit $status
