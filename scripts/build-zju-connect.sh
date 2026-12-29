#!/usr/bin/env bash
# 构建内嵌纯协议 VPN 客户端 zju-connect（静态编译 CGO_ENABLED=0，无需 TUN/NET_ADMIN 运行）
# 用法：
#   ./scripts/build-zju-connect.sh                 # 同时产出 linux-amd64（服务器上传用）与本机可执行文件
#   ZJU_SRC_DIR=/path/to/zju-connect ./scripts/build-zju-connect.sh  # 离线复用本地源码目录
# 产物默认放在 apps/api/bin/（已加入 .gitignore）：
#   apps/api/bin/linux-amd64/zju-connect  -> 上传到服务器 /home/fuck-working/apps/api/bin/zju-connect
#   apps/api/bin/zju-connect              -> 本机开发直接可用
set -euo pipefail

ZJU_VERSION="${ZJU_VERSION:-v1.3.1}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="$ROOT_DIR/apps/api/bin"

if ! command -v go >/dev/null 2>&1; then
  echo "错误：未找到 go 命令，请先安装 Go 1.25+（或手动从 zju-connect v${ZJU_VERSION#v} Release 下载 linux-amd64 二进制）" >&2
  exit 1
fi

CLEANUP_DIR=""
if [ -n "${ZJU_SRC_DIR:-}" ]; then
  SRC_DIR="$ZJU_SRC_DIR"
else
  CLEANUP_DIR="$(mktemp -d)"
  trap 'rm -rf "$CLEANUP_DIR"' EXIT
  SRC_DIR="$CLEANUP_DIR/src"
  echo ">> 拉取 zju-connect $ZJU_VERSION 源码..."
  git clone --depth 1 --branch "$ZJU_VERSION" https://github.com/mythologyli/zju-connect.git "$SRC_DIR"
fi

mkdir -p "$OUT_DIR/linux-amd64"

build_one() {
  local goos="$1" goarch="$2" dest="$3"
  echo ">> 构建 ${goos}/${goarch} -> $dest"
  (cd "$SRC_DIR" && CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
    go build -trimpath -ldflags "-s -w -X main.zjuConnectVersion=${ZJU_VERSION}" -o "$dest" .)
  chmod +x "$dest"
  ls -lh "$dest"
}

build_one linux amd64 "$OUT_DIR/linux-amd64/zju-connect"

HOST_GOOS="$(go env GOOS)"
HOST_GOARCH="$(go env GOARCH)"
build_one "$HOST_GOOS" "$HOST_GOARCH" "$OUT_DIR/zju-connect"

echo "完成。"
