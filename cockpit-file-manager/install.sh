#!/bin/sh
# Cockpit 文件管理插件安装脚本
set -e

if [ "$(id -u)" != "0" ]; then
  echo "请用 root 运行：sudo sh install.sh" >&2
  exit 1
fi

SRC=$(cd "$(dirname "$0")" && pwd)
DST=/usr/share/cockpit/file-manager

if [ ! -d /usr/share/cockpit ]; then
  echo "未找到 /usr/share/cockpit，请先安装 cockpit（apt install cockpit）" >&2
  exit 1
fi

mkdir -p "$DST"
cp -f "$SRC/manifest.json" "$SRC/index.html" "$SRC/app.js" "$SRC/app.css" "$DST"/
chown -R root:root "$DST"
chmod 755 "$DST"
chmod 644 "$DST"/*

echo "已安装到 $DST"
echo "刷新 Cockpit 页面后，左侧菜单会出现「文件管理」"