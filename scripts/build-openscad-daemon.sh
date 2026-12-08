#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
RUNTIME_DIR="$ROOT_DIR/.openscad-runtime"
OUT_BIN="$RUNTIME_DIR/openscad-daemon"
PATCH_SCRIPT="$ROOT_DIR/scripts/openscad-daemon/patch-openscad.mjs"

CMAKE_BIN="${CMAKE_BIN:-}"
if [ -z "$CMAKE_BIN" ]; then
  if [ -x "/opt/homebrew/opt/cmake/bin/cmake" ]; then
    CMAKE_BIN="/opt/homebrew/opt/cmake/bin/cmake"
  else
    CMAKE_BIN="$(command -v cmake)"
  fi
fi

export PATH="/opt/homebrew/opt/gettext/bin:/opt/homebrew/opt/bison/bin:/opt/homebrew/bin:$PATH"

WORK_DIR="${AGENTSCAD_DAEMON_BUILD_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/agentscad-openscad-daemon-XXXXXX")}"
SRC_DIR="$WORK_DIR/src"
BUILD_DIR="$WORK_DIR/build"

cleanup() {
  if [ "${KEEP_BUILD_DIR:-0}" != "1" ]; then
    rm -rf "$WORK_DIR"
  else
    echo "Kept build directory at $WORK_DIR"
  fi
}
trap cleanup EXIT

OPENSCAD_REF="${AGENTSCAD_OPENSCAD_REF:-21780e0987e72f6ea9ceaa5a8e2d41f58fe66b96}"
echo "Fetching OpenSCAD $OPENSCAD_REF (shallow) into $SRC_DIR ..."
mkdir -p "$SRC_DIR"
git -C "$SRC_DIR" init -q
git -C "$SRC_DIR" remote add origin https://github.com/openscad/openscad.git
git -C "$SRC_DIR" fetch --depth 1 origin "$OPENSCAD_REF"
git -C "$SRC_DIR" checkout -q FETCH_HEAD
git -C "$SRC_DIR" submodule update --init --depth 1 \
  submodules/manifold \
  submodules/Clipper2 \
  submodules/sanitizers-cmake

node "$PATCH_SCRIPT" "$SRC_DIR/src/openscad.cc"

BISON_EXE="${BISON_EXECUTABLE:-/opt/homebrew/opt/bison/bin/bison}"
if [ ! -x "$BISON_EXE" ]; then
  BISON_EXE="$(command -v bison)"
fi

"$CMAKE_BIN" -S "$SRC_DIR" -B "$BUILD_DIR" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DNULLGL=ON \
  -DAPPLE_UNIX=ON \
  -DENABLE_MANIFOLD=ON \
  -DENABLE_CGAL=ON \
  -DUSE_BUILTIN_MANIFOLD=ON \
  -DUSE_BUILTIN_CLIPPER2=ON \
  -DUSE_MIMALLOC=OFF \
  -DENABLE_TESTS=OFF \
  -DENABLE_HIDAPI=OFF \
  -DENABLE_SPNAV=OFF \
  -DCMAKE_REQUIRE_FIND_PACKAGE_Lib3MF=OFF \
  -DCMAKE_FIND_FRAMEWORK=LAST \
  -DBISON_EXECUTABLE="$BISON_EXE" \
  -DCMAKE_PREFIX_PATH="/opt/homebrew;/opt/homebrew/opt/bison;/opt/homebrew/opt/gettext;/opt/homebrew/opt/libzip;/opt/homebrew/opt/openssl@3;/opt/homebrew/opt/icu4c@79" \
  -DCMAKE_CXX_FLAGS="-I/opt/homebrew/include"

JOBS="$(sysctl -n hw.ncpu 2>/dev/null || echo 8)"
ninja -C "$BUILD_DIR" -j "$JOBS"

CANDIDATE="$BUILD_DIR/openscad"
if [ ! -x "$CANDIDATE" ] && [ -x "$BUILD_DIR/OpenSCAD.app/Contents/MacOS/OpenSCAD" ]; then
  CANDIDATE="$BUILD_DIR/OpenSCAD.app/Contents/MacOS/OpenSCAD"
fi
if [ ! -x "$CANDIDATE" ]; then
  echo "Built executable not found in $BUILD_DIR" >&2
  exit 1
fi

mkdir -p "$RUNTIME_DIR"
cp "$CANDIDATE" "$OUT_BIN.tmp"
chmod 755 "$OUT_BIN.tmp"
mv "$OUT_BIN.tmp" "$OUT_BIN"

echo "Built $OUT_BIN:"
ls -lh "$OUT_BIN"
if command -v otool >/dev/null 2>&1; then
  echo "Checking linked libraries (expecting zero Qt/Cocoa/OpenGL frameworks):"
  otool -L "$OUT_BIN"
fi
