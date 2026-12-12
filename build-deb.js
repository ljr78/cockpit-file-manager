/*
 * 构建 Debian 安装包（无外部依赖，纯 Node 生成 ar + tar.gz）
 * 用法：node build-deb.js
 * 产物：cockpit-file-manager_1.5.1_all.deb
 */
"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");

const ROOT = __dirname;
const SRC = path.join(ROOT, "cockpit-file-manager");
const PKG = "cockpit-file-manager";
const VERSION = "1.5.1";
const OUT = path.join(ROOT, `${PKG}_${VERSION}_all.deb`);
const INSTALL_DIR = "usr/share/cockpit/file-manager";
const FILES = ["manifest.json", "index.html", "app.js", "app.css"];

const MTIME = Math.floor(new Date("2026-12-11T10:00:00+08:00").getTime() / 1000);

/* ---------------------------------- tar ---------------------------------- */

function octal(value, len) {
  return value.toString(8).padStart(len - 1, "0") + "\0";
}

function tarHeader(name, mode, size, type) {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, "utf8");
  h.write(octal(mode, 8), 100, 8, "ascii");
  h.write(octal(0, 8), 108, 8, "ascii");
  h.write(octal(0, 8), 116, 8, "ascii");
  h.write(octal(size, 12), 124, 12, "ascii");
  h.write(octal(MTIME, 12), 136, 12, "ascii");
  h.write("        ", 148, 8, "ascii"); // 校验和占位（8 空格）
  h.write(type, 156, 1, "ascii");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  h.write("root", 265, 32, "ascii");
  h.write("root", 297, 32, "ascii");
  h.write(octal(0, 8), 329, 8, "ascii");
  h.write(octal(0, 8), 337, 8, "ascii");

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return h;
}

function buildTar(entries) {
  const chunks = [];
  entries.forEach((e) => {
    const data = e.data || Buffer.alloc(0);
    chunks.push(tarHeader(e.name, e.mode, data.length, e.type));
    if (data.length) {
      chunks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) chunks.push(Buffer.alloc(pad, 0));
    }
  });
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

/* ---------------------------------- ar ----------------------------------- */

function arMember(name, data) {
  const h = Buffer.alloc(60, 0x20);
  h.write(name, 0, 16, "ascii");
  h.write(String(MTIME), 16, 12, "ascii");
  h.write("0", 28, 6, "ascii");
  h.write("0", 34, 6, "ascii");
  h.write("100644", 40, 8, "ascii");
  h.write(String(data.length), 48, 10, "ascii");
  h.write("`\n", 58, 2, "ascii");
  const pad = data.length % 2 ? Buffer.from("\n") : Buffer.alloc(0);
  return Buffer.concat([h, data, pad]);
}

function buildAr(members) {
  return Buffer.concat([Buffer.from("!<arch>\n"), ...members.map((m) => arMember(m.name, m.data))]);
}

/* -------------------------------- package -------------------------------- */

const dataEntries = [
  { name: "./", mode: 0o755, type: "5" },
  { name: "./usr/", mode: 0o755, type: "5" },
  { name: "./usr/share/", mode: 0o755, type: "5" },
  { name: "./usr/share/cockpit/", mode: 0o755, type: "5" },
  { name: `./${INSTALL_DIR}/`, mode: 0o755, type: "5" },
];

const md5Lines = [];
FILES.forEach((f) => {
  const buf = fs.readFileSync(path.join(SRC, f));
  /* app.js 里写死在状态栏显示的版本号必须与包版本一致，否则打包直接失败 */
  if (f === "app.js") {
    const m = buf.toString("utf8").match(/var APP_VERSION = "([^"]+)"/);
    if (!m) throw new Error("app.js 缺少 APP_VERSION 常量");
    if (m[1] !== VERSION) {
      throw new Error(`版本号不一致：build-deb.js VERSION=${VERSION}，app.js APP_VERSION=${m[1]}`);
    }
  }
  dataEntries.push({ name: `./${INSTALL_DIR}/${f}`, mode: 0o644, type: "0", data: buf });
  md5Lines.push(`${crypto.createHash("md5").update(buf).digest("hex")}  ${INSTALL_DIR}/${f}`);
});

const installedSize = Math.ceil(
  dataEntries.filter((e) => e.type === "0").reduce((a, e) => a + e.data.length, 0) / 1024
);

const control = [
  `Package: ${PKG}`,
  `Version: ${VERSION}`,
  "Section: admin",
  "Priority: optional",
  "Architecture: all",
  `Depends: cockpit (>= 230)`,
  `Installed-Size: ${installedSize}`,
  "Maintainer: Liu Shengxin <shengxin@localhost>",
  "Description: Cockpit file manager plugin (tree + file list)",
  " 在 Cockpit 中新增「文件管理」页面：左侧目录树、右侧文件列表，",
  " 支持浏览、新建/删除/重命名、上传下载、chmod/chown 以及挂载点切换。",
  " 纯前端实现，无额外后端服务，复用 Cockpit 的 sudo 提权。",
  "",
].join("\n");

const postinst = [
  "#!/bin/sh",
  "set -e",
  'if [ "$1" = "configure" ]; then',
  "  if [ -d /usr/share/cockpit/file-manager ]; then",
  "    chmod 755 /usr/share/cockpit/file-manager",
  "    chmod 644 /usr/share/cockpit/file-manager/*",
  "  fi",
  "fi",
  "exit 0",
  "",
].join("\n");

const controlEntries = [
  { name: "./", mode: 0o755, type: "5" },
  { name: "./control", mode: 0o644, type: "0", data: Buffer.from(control, "utf8") },
  { name: "./md5sums", mode: 0o644, type: "0", data: Buffer.from(md5Lines.join("\n") + "\n", "utf8") },
  { name: "./postinst", mode: 0o755, type: "0", data: Buffer.from(postinst, "utf8") },
];

const controlGz = zlib.gzipSync(buildTar(controlEntries), { level: 9 });
const dataGz = zlib.gzipSync(buildTar(dataEntries), { level: 9 });

const deb = buildAr([
  { name: "debian-binary", data: Buffer.from("2.0\n", "ascii") },
  { name: "control.tar.gz", data: controlGz },
  { name: "data.tar.gz", data: dataGz },
]);

fs.writeFileSync(OUT, deb);
console.log(`built: ${path.basename(OUT)}  ${deb.length} bytes`);

/* -------------------------------- 自检 ----------------------------------- */

function selfCheck() {
  const buf = fs.readFileSync(OUT);
  if (buf.slice(0, 8).toString("ascii") !== "!<arch>\n") throw new Error("ar 头不正确");

  const members = [];
  let off = 8;
  while (off + 60 <= buf.length) {
    const hdr = buf.slice(off, off + 60);
    const name = hdr.slice(0, 16).toString("ascii").trim();
    if (!name) break;
    const size = parseInt(hdr.slice(48, 58).toString("ascii").trim(), 10);
    members.push({ name, size, data: buf.slice(off + 60, off + 60 + size) });
    off += 60 + size + (size % 2);
  }
  const names = members.map((m) => m.name).join(", ");
  if (names !== "debian-binary, control.tar.gz, data.tar.gz") throw new Error("成员顺序不正确: " + names);

  const controlTar = zlib.gunzipSync(members[1].data).toString("latin1");
  ["control", "md5sums", "postinst"].forEach((f) => {
    if (controlTar.indexOf("./" + f) < 0) throw new Error("control.tar 缺少 " + f);
  });
  const dataTar = zlib.gunzipSync(members[2].data).toString("latin1");
  FILES.forEach((f) => {
    if (dataTar.indexOf(`${INSTALL_DIR}/${f}`) < 0) throw new Error("data.tar 缺少 " + f);
  });

  /* 逐条解析 tar 头，确认名称/权限/大小/类型都符合预期 */
  function listTar(gz) {
    const buf = zlib.gunzipSync(gz);
    const out = [];
    let p = 0;
    while (p + 512 <= buf.length) {
      const hdr = buf.slice(p, p + 512);
      if (hdr.every((b) => b === 0)) break;
      const name = hdr.slice(0, 100).toString("utf8").replace(/\0.*$/, "");
      if (!name) break;
      const mode = parseInt(hdr.slice(100, 108).toString("ascii").replace(/\0/g, ""), 8);
      const size = parseInt(hdr.slice(124, 136).toString("ascii").replace(/\0/g, ""), 8);
      const type = hdr.slice(156, 157).toString("ascii");
      const chk = parseInt(hdr.slice(148, 154).toString("ascii"), 8);
      const copy = Buffer.from(hdr);
      copy.write("        ", 148, 8, "ascii");
      let sum = 0;
      for (const b of copy) sum += b;
      if (sum !== chk) throw new Error(`tar 校验和不匹配: ${name}`);
      if (hdr.slice(257, 262).toString("ascii") !== "ustar") throw new Error(`tar magic 不正确: ${name}`);
      out.push({ name, mode, size, type });
      p += 512 + (type === "5" ? 0 : Math.ceil(size / 512) * 512);
    }
    return out;
  }

  const dataList = listTar(members[2].data);
  console.log("data.tar.gz:");
  dataList.forEach((e) => console.log(`  ${e.type === "5" ? "d" : "-"} ${e.mode.toString(8).padStart(4, "0")} ${String(e.size).padStart(6)}  ${e.name}`));
  listTar(members[1].data).forEach((e) => {
    if (e.type === "0" && e.mode !== 0o644 && e.name !== "./postinst") throw new Error("control 文件权限异常 " + e.name);
  });
  if (control.indexOf("Package: ") !== 0) throw new Error("control 首行异常");
  console.log("self-check ok:", members.map((m) => `${m.name}(${m.size})`).join(" "));
}

selfCheck();