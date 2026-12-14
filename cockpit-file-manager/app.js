/* global cockpit */
/*
 * Cockpit 文件管理插件
 * 左：目录树（惰性加载）  右：文件列表 + 编辑/上传/下载/权限/属主
 * 所有系统操作通过 cockpit.spawn 以尽量小的权限面执行，默认 superuser: "try"
 */
(function () {
  "use strict";

  var SUPER = "try";
  var APP_VERSION = "1.5.9";                 // 与 build-deb.js 的 VERSION 保持一致（打包时校验）
  var TEXT_LIMIT = 4 * 1024 * 1024;          // 文本编辑器上限
  var UPLOAD_LIMIT = 200 * 1024 * 1024;      // 单文件上传上限
  var DL_CHUNK = 4 * 1024 * 1024;            // 下载分块（4MB，必须是 1MB 的整数倍）
  var DL_BLOCKS = DL_CHUNK / 1048576;        // dd 的 count，与 DL_CHUNK 保持联动
  var DL_LIMIT = 512 * 1024 * 1024;          // 浏览器端下载上限（整文件走内存）

  // find -printf 格式：名称 类型 大小 属主 属组 mtime 符号权限 八进制权限 链接目标
  // 注意：find 的 %m 才是八进制权限，%a 是访问时间
  var LIST_FMT = "%f\\t%y\\t%s\\t%u\\t%g\\t%T@\\t%M\\t%m\\t%l\\n";
  /* 权限探测与列目录合并成一次进程调用：原来“先 test 再 find”要两个来回 */
  var DENY_MARK = "@@FM_DENIED@@";
  var SCRIPT_LIST = 'if ! test -r "$1" || ! test -x "$1"; then echo "' + DENY_MARK + '"; exit 0; fi; ' +
    'find "$1" -mindepth 1 -maxdepth 1 -printf "$2" 2>/dev/null || true';
  var SCRIPT_SUBDIRS = 'find "$1" -mindepth 1 -maxdepth 1 -type d -printf "%f\\n" 2>/dev/null || true';

  /* 导航脚本：一次调用同时返回「各级祖先目录的子目录」+「当前目录的完整列表」。
     切换目录原来要发 2~3 个请求（列表一个、树逐层展开各一个，且是串行），
     合并后整个导航只有一次进程往返。当前目录的子目录直接从列表里筛 type=d，
     不再单独 find 一遍。 */
  var SUB_MARK = "@@FM_SUB@@";
  var LIST_MARK = "@@FM_LIST@@";
  var SCRIPT_NAV = 'cwd="$1"; fmt="$2"; shift 2; ' +
    'for d in "$@"; do printf \'' + SUB_MARK + '%s\\n\' "$d"; ' +
    'find "$d" -mindepth 1 -maxdepth 1 -type d -printf "%f\\n" 2>/dev/null || true; done; ' +
    'printf \'' + LIST_MARK + '\\n\'; ' +
    'if ! test -r "$cwd" || ! test -x "$cwd"; then printf \'' + DENY_MARK + '\\n\'; exit 0; fi; ' +
    'find "$cwd" -mindepth 1 -maxdepth 1 -printf "$fmt" 2>/dev/null || true';

  var MOUNT_SKIP = {
    proc: 1, sysfs: 1, devtmpfs: 1, devpts: 1, securityfs: 1, debugfs: 1,
    tracefs: 1, pstore: 1, bpf: 1, configfs: 1, fusectl: 1, mqueue: 1,
    hugetlbfs: 1, autofs: 1, "binfmt_misc": 1, efivarfs: 1, rpc_pipefs: 1,
    nsfs: 1, cgroup: 1, cgroup2: 1, squashfs: 1, ramfs: 1
  };

  var PRESET_ROOTS = ["/", "/home", "/etc", "/var", "/opt", "/srv", "/mnt", "/media", "/tmp", "/root"];

  /* 缺省目录：Cockpit 登录用户的主目录。
     注意本插件的命令走的是 Cockpit 的特权通道（通常以 root 执行），
     直接读 $HOME 只会拿到 /root，所以必须先问 cockpit.user() 拿登录账户的主目录；
     缓存也按用户名分键，避免换账号后沿用别人的主目录 */
  var homeDir = "";
  var homeUser = "";
  var HOME_KEY = "fm.home";

  function homeKey(user) { return HOME_KEY + (user ? "." + user : ""); }

  function cachedHome(user) {
    try {
      var v = localStorage.getItem(homeKey(user)) || "";
      return v.charAt(0) === "/" ? v : "";
    } catch (e) { return ""; }
  }

  function cacheHome(user, home) {
    try { localStorage.setItem(homeKey(user), home); } catch (e) { }
  }

  function cockpitUser() {
    return new Promise(function (resolve) {
      try {
        if (window.cockpit && cockpit.user) {
          cockpit.user().then(function (u) { resolve(u || {}); }, function () { resolve({}); });
        } else {
          resolve({});
        }
      } catch (e) { resolve({}); }
    });
  }

  /* 依次尝试：cockpit.user().home → 该用户的缓存 → 服务器 $HOME / getent 兜底 */
  function detectHome() {
    var q = homeUser ? 'getent passwd ' + JSON.stringify(homeUser) + ' | cut -d: -f6'
      : 'printf %s "$HOME"';
    return api(["/bin/sh", "-c", q]).then(function (out) {
      var home = (out || "").trim();
      if (!home || home.charAt(0) !== "/") return "";
      cacheHome(homeUser, home);
      return home;
    }).catch(function () { return ""; });
  }

  function resolveHome() {
    return cockpitUser().then(function (user) {
      homeUser = user.name || "";
      var home = user.home || "";
      if (home && home.charAt(0) === "/") {
        cacheHome(homeUser, home);
        return home;
      }
      return cachedHome(homeUser) || detectHome();
    });
  }

  function presetRoots() {
    var list = PRESET_ROOTS.slice();
    if (!homeDir) return list;
    var i = list.indexOf(homeDir);
    if (i >= 0) list.splice(i, 1);
    list.unshift(homeDir);
    return list;
  }

  var state = {
    user: "",
    sudo: false,
    root: "/",
    cwd: "/",
    entries: [],
    filter: "",
    showHidden: false,
    sortKey: "name",
    sortDir: 1,
    clip: null,
    denied: false,
    loading: false,
    mounts: [],       /* 可用挂载点，供“常用位置”下拉使用 */
    sel: [],          /* 选中的路径（可多选） */
    anchor: null      /* shift 连选的起点 */
  };

  var tree = { rootPath: "/", rootNode: null, map: new Map() };
  var editorState = { path: null };

  /* ------------------------------------------------------------------ */
  /* 基础工具                                                            */
  /* ------------------------------------------------------------------ */

  function $(sel, rootEl) { return (rootEl || document).querySelector(sel); }
  function $$(sel, rootEl) { return Array.prototype.slice.call((rootEl || document).querySelectorAll(sel)); }

  function h(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }

  /* 列表行改用字符串拼装 + 一次 innerHTML 落地，比逐格创建 DOM 节点快一个量级；
     拼装前必须转义，避免文件名里的 < > & 破坏结构 */
  function esc(s) {
    var t = String(s === undefined || s === null ? "" : s);
    if (t.indexOf("&") < 0 && t.indexOf("<") < 0 && t.indexOf(">") < 0 && t.indexOf('"') < 0) return t;
    return t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function joinPath(dir, name) {
    if (dir === "/") return "/" + name;
    return dir.replace(/\/+$/, "") + "/" + name;
  }

  function parentPath(p) {
    var t = String(p).replace(/\/+$/, "");
    if (!t) return "/";
    var i = t.lastIndexOf("/");
    return i <= 0 ? "/" : t.slice(0, i);
  }

  function baseName(p) {
    var t = String(p).replace(/\/+$/, "");
    var i = t.lastIndexOf("/");
    return i < 0 ? t : t.slice(i + 1);
  }

  function errText(e) {
    if (!e) return "未知错误";
    var m = e.message ? String(e.message) : String(e);
    m = m.replace(/\s+$/, "");
    return m || "未知错误";
  }

  function fmtSize(n) {
    if (!n) return "0 B";
    if (typeof cockpit !== "undefined" && cockpit.format_bytes) {
      try { return cockpit.format_bytes(n); } catch (e) { /* fallthrough */ }
    }
    var units = ["B", "KB", "MB", "GB", "TB", "PB"];
    var i = 0, v = n;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return (i === 0 ? String(v) : v.toFixed(1)) + " " + units[i];
  }

  function pad2(x) { return x < 10 ? "0" + x : String(x); }

  function fmtTime(sec) {
    if (!sec) return "—";
    var d = new Date(sec * 1000);
    if (isNaN(d.getTime())) return "—";
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) +
      " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  function randToken() {
    var arr = new Uint8Array(5);
    try { window.crypto.getRandomValues(arr); } catch (e) { /* ignore */ }
    var s = "";
    for (var i = 0; i < arr.length; i++) s += ("0" + arr[i].toString(16)).slice(-2);
    return s + Date.now().toString(36);
  }

  /* 内联图标（stroke 描边，跟随文字颜色） */
  var ICONS = {
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    download: '<path d="M12 3v12"/><path d="M7 11l5 5 5-5"/><path d="M4 21h16"/>',
    rename: '<path d="M3 7h9"/><path d="M3 13h6"/><path d="M17.8 9.2l2 2-6.3 6.3h-2.3v-2.3z"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h7"/>',
    cut: '<circle cx="6" cy="6" r="2.6"/><circle cx="6" cy="18" r="2.6"/><path d="M20 4L8.1 15.9"/><path d="M14.5 14.5L20 20"/><path d="M8.1 8.1L12 12"/>',
    perm: '<rect x="4.5" y="10.5" width="15" height="10" rx="2"/><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 16v-4.5"/><path d="M12 8h.01"/>',
    trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M6.5 6l1 14h9l1-14"/>',
    newfolder: '<path d="M3 7V5a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 10v6"/><path d="M9 13h6"/>',
    newfile: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M12 12v5"/><path d="M9.5 14.5h5"/>',
    upload: '<path d="M12 17V5"/><path d="M7 9l5-5 5 5"/><path d="M4 21h16"/>',
    paste: '<rect x="6" y="4" width="12" height="17" rx="2"/><path d="M9 4V3h6v1"/><path d="M9.5 11h5"/><path d="M9.5 15h5"/>',
    caret: '<path d="M6 9l6 6 6-6"/>',
    refresh: '<path d="M20.5 12a8.5 8.5 0 1 1-2.6-6.1"/><path d="M20.5 4v5h-5"/>'
  };

  function iconEl(name) {
    var span = document.createElement("span");
    span.className = "ico";
    var d = ICONS[name] || ICONS.info;
    span.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"' +
      ' stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + "</svg>";
    return span;
  }

  /* 图标按钮：图标 + title/aria 文字提示 */
  function iconBtn(name, title, onClick, cls) {
    var b = h("button", "ibtn" + (cls ? " " + cls : ""));
    b.type = "button";
    b.title = title;
    b.setAttribute("aria-label", title);
    b.append(iconEl(name));
    b.addEventListener("click", function (ev) { ev.stopPropagation(); onClick(ev); });
    return b;
  }

  /* 工具栏按钮统一填图标（HTML 里只留空壳，方便改文案） */
  function fillButton(id, icon, title) {
    var b = document.getElementById(id) || $(id);
    if (!b) return;
    b.textContent = "";
    b.append(iconEl(icon));
    if (title) { b.title = title; b.setAttribute("aria-label", title); }
  }

  function iconFor(e) {
    if (e.type === "d") return "📁";
    if (e.type === "l") return "🔗";
    if (e.type === "c" || e.type === "b") return "⚙";
    if (e.type === "p") return "🕳";
    if (e.type === "s") return "🧩";
    return "📄";
  }

  /* ------------------------------------------------------------------ */
  /* 与 Cockpit 通信                                                     */
  /* ------------------------------------------------------------------ */

  function apiOnce(args, options) {
    return new Promise(function (resolve, reject) {
      var opts = Object.assign({ superuser: SUPER, err: "message" }, options || {});
      var out = "";
      var proc;
      try {
        proc = cockpit.spawn(args, opts);
      } catch (e) {
        reject(new Error(errText(e)));
        return;
      }
      proc.stream(function (data) { out += data; });
      proc.then(
        function () { resolve(out); },
        function (e) {
          var msg = e && e.message ? String(e.message).trim() : String(e);
          reject(new Error(msg || "命令执行失败"));
        }
      );
    });
  }

  function api(args, options) {
    return apiOnce(args, options).catch(function (err) {
      /* 兼容个别版本不支持 superuser: "try" 的情况：退回到普通权限再试一次 */
      if (SUPER && !(options && options.superuser) && /superuser/i.test(errText(err))) {
        SUPER = "";
        return apiOnce(args, options);
      }
      throw err;
    });
  }

  function statPath(path) {
    return api(["stat", "-c", "%s|%a|%U|%G|%F", "--", path]).then(function (out) {
      var p = out.trim().split("|");
      if (p.length < 5) throw new Error("无法读取文件属性");
      return {
        size: parseInt(p[0], 10) || 0,
        mode: p[1] || "",
        owner: p[2] || "",
        group: p[3] || "",
        kind: p[4] || ""
      };
    });
  }

  function statFull(path) {
    var fmt = "%n|%F|%s|%a|%U|%G|%i|%h|%y|%x|%z";
    return api(["stat", "-c", fmt, "--", path]).then(function (out) {
      var p = out.trim().split("|");
      return {
        path: p[0], kind: p[1], size: parseInt(p[2], 10) || 0, mode: p[3],
        owner: p[4], group: p[5], inode: p[6], links: p[7],
        mtime: p[8], atime: p[9], ctime: p[10]
      };
    });
  }

  function pathExists(p) {
    return api(["/bin/sh", "-c", 'test -e "$1"', "sh", p])
      .then(function () { return true; })
      .catch(function () { return false; });
  }

  function resolveReal(p) {
    return api(["readlink", "-f", "--", p]).then(function (out) {
      var t = out.trim();
      return t || p;
    }).catch(function () { return p; });
  }

  /* ------------------------------------------------------------------ */
  /* 读写文件内容                                                        */
  /* ------------------------------------------------------------------ */

  function u8ToB64(u8) {
    var out = "";
    var CH = 0x8000;
    for (var i = 0; i < u8.length; i += CH) {
      out += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    }
    return btoa(out);
  }

  function b64ToU8(b64) {
    var bin = atob(String(b64).replace(/\s+/g, ""));
    var u8 = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }

  async function readBytes(path, onProgress) {
    var st = await statPath(path);
    var size = st.size;
    if (!size) return new Uint8Array(0);

    var parts = [];
    for (var off = 0; off < size; off += DL_CHUNK) {
      var skip = String(Math.floor(off / 1048576));
      /* eslint-disable no-await-in-loop */
      var b64 = await api(["/bin/sh", "-c",
        'dd if="$1" bs=1048576 skip="$2" count="$3" 2>/dev/null | base64 -w0',
        "sh", path, skip, String(DL_BLOCKS)]);
      parts.push(b64ToU8(b64));
      if (onProgress) onProgress(Math.min(off + DL_CHUNK, size), size);
    }

    var total = 0;
    parts.forEach(function (p) { total += p.length; });
    if (total !== size) {
      throw new Error("读取不完整（期望 " + size + " 字节，实际 " + total + " 字节），可能是权限不足或文件已变化");
    }
    var out = new Uint8Array(total);
    var o = 0;
    parts.forEach(function (p) { out.set(p, o); o += p.length; });
    return out;
  }

  async function writeBytes(path, u8) {
    var mode = "";
    try { mode = (await statPath(path)).mode; } catch (e) { mode = ""; }
    var real = await resolveReal(path);
    var token = "/tmp/.cockpit-fm-" + randToken();
    var b64 = u8ToB64(u8);
    var PART = 8 * 1024 * 1024;          // 必须是 4 的整数倍，保证每段独立的 base64
    var parts = [];
    for (var i = 0; i < b64.length; i += PART) parts.push(b64.slice(i, i + PART));
    if (!parts.length) parts.push("");

    try {
      for (var n = 0; n < parts.length; n++) {
        var partPath = token + "." + ("000" + n).slice(-3);
        /* eslint-disable no-await-in-loop */
        await cockpit.file(partPath).replace(parts[n]);
      }
    } catch (e) {
      /* 清理已写入的分片 */
      api(["/bin/sh", "-c", 'rm -f -- "$1".* ', "sh", token]).catch(function () {});
      throw new Error("写入临时文件失败：" + errText(e));
    }

    var script = 'cat -- "$1".* > "$1.all" || exit 1; ' +
      'base64 -d "$1.all" > "$2.cockpit-tmp" || exit 1; ' +
      'rc=0; mv -f -- "$2.cockpit-tmp" "$2" || rc=1; ' +
      'rm -f -- "$1".* ; exit $rc';

    try {
      await api(["/bin/sh", "-c", script, "sh", token, real]);
    } catch (e) {
      await api(["/bin/sh", "-c", 'rm -f -- "$1".* ', "sh", token]).catch(function () {});
      throw new Error(errText(e));
    }

    if (mode) await api(["chmod", mode, "--", real]).catch(function () {});
  }

  function downloadEntry(e) {
    if (e.type === "d") return downloadDir(e.path, e.name);
    return downloadFile(e.path, e.name);
  }

  /* Cockpit 300+ 移除了 cockpit.download，改用「读字节 + Blob + a[download]」落地 */
  function saveBlob(u8, filename) {
    var blob = new Blob([u8], { type: "application/octet-stream" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename || "download.bin";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      if (a.parentNode) a.parentNode.removeChild(a);
      URL.revokeObjectURL(url);
    }, 30000);
  }

  function downloadFile(path, name) {
    toast("正在读取 " + name + "…", null);
    return statPath(path).then(function (st) {
      if (st.size > DL_LIMIT) {
        throw new Error("文件 " + fmtSize(st.size) + " 超过浏览器下载上限 " + fmtSize(DL_LIMIT) +
          "，请用 scp/sftp 或终端下载");
      }
      return readBytes(path);
    }).then(function (u8) {
      saveBlob(u8, name);
      toast("已开始下载 " + name + "（" + fmtSize(u8.length) + "）", "ok");
    }).catch(function (err) {
      toast("下载失败：" + errText(err), "error");
    });
  }

  function downloadDir(path, name) {
    var dir = "/var/tmp/cockpit-fm-" + randToken();
    var leaf = name.replace(/\/+$/, "");
    var target = joinPath(dir, leaf + ".tar.gz");
    toast("正在打包 " + name + "…", null);
    return api(["mkdir", "-p", "--", dir])
      .then(function () { return api(["tar", "-czf", target, "-C", parentPath(path), "--", baseName(path)]); })
      .then(function () { return statPath(target); })
      .then(function (st) {
        if (st.size > DL_LIMIT) {
          throw new Error("打包后 " + fmtSize(st.size) + " 超过浏览器下载上限 " + fmtSize(DL_LIMIT) +
            "，请用 scp/sftp 或终端下载");
        }
        return readBytes(target);
      })
      .then(function (u8) {
        saveBlob(u8, leaf + ".tar.gz");
        toast("已开始下载 " + leaf + ".tar.gz（" + fmtSize(u8.length) + "）", "ok");
      })
      .catch(function (err) {
        toast("打包失败：" + errText(err), "error");
      })
      .then(function () {
        return api(["rm", "-rf", "--", dir]).catch(function () {});
      });
  }

  /* ------------------------------------------------------------------ */
  /* 目录列表                                                            */
  /* ------------------------------------------------------------------ */

  /* 目录列表与子目录缓存：短时间内重复进入同一目录直接秒开，树展开也不再单独请求 */
  var dirCache = new Map();   // path -> { rows, at, denied }
  var subCache = new Map();   // path -> 子目录名数组（未过滤隐藏项）
  var DIR_TTL = 10000;        // 预取时判定“够新”的时限
  var DIR_PAINT_TTL = 300000; // 缓存最多撑 5 分钟：先用它秒开，随后自动核对最新内容

  function bustCaches() {
    dirCache.clear();
    subCache.clear();
  }

  function parseRow(dir, line) {
    var p = line.split("\t");
    var name = p[0];
    if (!name || name === "." || name === "..") return null;
    return {
      name: name,
      type: p[1] || "?",
      size: parseInt(p[2], 10) || 0,
      owner: p[3] || "",
      group: p[4] || "",
      mtime: parseFloat(p[5]) || 0,
      perm: p[6] || "",
      octal: p[7] || "",
      link: p[8] || "",
      path: joinPath(dir, name)
    };
  }

  function finishRows(rows) {
    classifyBinary(rows);
    refineBinary(rows);
    return rows;
  }

  /* 当前目录的所有上级目录（不含自身，含 "/"） */
  function ancestorPaths(p) {
    var segs = String(p || "/").split("/").filter(Boolean);
    if (!segs.length) return [];
    var out = ["/"];
    var cur = "";
    for (var i = 0; i < segs.length - 1; i++) {
      cur = cur + "/" + segs[i];
      out.push(cur);
    }
    return out;
  }

  /* 一次请求拿回：祖先目录的子目录 + 当前目录完整列表 */
  function listNav(dir, ancestors, force) {
    var anc = (ancestors || []).slice();
    return api(["/bin/sh", "-c", SCRIPT_NAV, "sh", dir, LIST_FMT].concat(anc)).then(function (out) {
      var subs = {};
      var rows = [];
      var denied = false;
      var mode = "";
      var cur = null;
      out.split("\n").forEach(function (line) {
        if (!line) return;
        if (line.indexOf(SUB_MARK) === 0) {
          mode = "sub";
          cur = line.slice(SUB_MARK.length);
          subs[cur] = subs[cur] || [];
          return;
        }
        if (line.indexOf(LIST_MARK) === 0) { mode = "list"; return; }
        if (line === DENY_MARK) { denied = true; return; }
        if (mode === "sub") { if (cur) subs[cur].push(line); return; }
        if (mode === "list") {
          var row = parseRow(dir, line);
          if (row) rows.push(row);
        }
      });
      if (denied) {
        var err = new Error("没有读取该目录的权限");
        err.denied = true;
        err.subs = subs;
        throw err;
      }
      subs[dir] = rows.filter(function (r) { return r.type === "d"; }).map(function (r) { return r.name; });
      return { rows: finishRows(rows), subs: subs };
    });
  }

  /* 把子目录缓存写进去，顺手补齐目录树里对应的节点（有就补，没有就等建树时用） */
  function primeSubdirs(path, dirs) {
    subCache.set(path, dirs);
    var node = tree.map.get(path);
    if (node && !node.loaded && !node.pending) applySubdirs(node, dirs);
  }

  /* 是否文本可直接按扩展名判断（零延迟）；拿不准的再放到首屏之后确认 */
  function isTextMime(m) {
    if (!m) return false;
    if (/^text\//.test(m)) return true;
    if (/[+\/](json|xml)$/.test(m)) return true;
    return /^(application\/(javascript|ecmascript|x-sh|x-shellscript|x-perl|x-python|x-ruby|x-php|x-empty|toml|x-yaml|yaml)|inode\/x-empty)$/.test(m);
  }

  var TEXT_EXT = /\.(txt|text|md|markdown|conf|cnf|cfg|ini|json|ya?ml|xml|html?|css|scss|js|mjs|cjs|ts|tsx|jsx|sh|bash|zsh|fish|py|pl|rb|php|c|h|hh|cc|cpp|hpp|go|rs|java|kt|sql|lua|awk|sed|vim|log|service|socket|timer|target|mount|path|rules|list|sources|env|properties|toml|dockerfile|gitignore|gitconfig)$/i;

  var BIN_EXT = /\.(png|jpe?g|gif|bmp|webp|avif|ico|svgz|tiff?|psd|deb|rpm|apk|gz|tgz|bz2|xz|zst|lz4|lzma|zip|7z|rar|tar|jar|war|ear|iso|img|vmdk|qcow2|so|dylib|a|o|lo|la|pyc|pyo|class|wasm|bin|exe|dll|msi|pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|mp3|mp4|m4a|flac|ogg|opus|wav|aac|mkv|avi|mov|webm|ttf|otf|ttc|woff2?|eot|db|sqlite3?|mdb|swp|lock|dat|core|dmp)$/i;

  /* 目录、软链接、设备、socket 一律不给编辑按钮；普通文件先按扩展名秒判 */
  function classifyBinary(rows) {
    rows.forEach(function (r) {
      if (r.type === "f") r.binary = BIN_EXT.test(r.name);
      else if (r.type !== "d") r.binary = true;
    });
  }

  /* 扩展名两头都不认识的普通文件，首屏渲染完再问一次 file，问到就修正标记。
     只影响“编辑文件”按钮是否出现，不阻塞列表显示。 */
  function refineBinary(rows) {
    var unknown = rows.filter(function (r) {
      return r.type === "f" && !BIN_EXT.test(r.name) && !TEXT_EXT.test(r.name);
    });
    if (!unknown.length) return;
    var idle = window.requestIdleCallback || function (fn) { return setTimeout(fn, 150); };
    idle(function () {
      var CHUNK = 400, parts = [];
      for (var i = 0; i < unknown.length; i += CHUNK) parts.push(unknown.slice(i, i + CHUNK));
      parts.forEach(function (part) {
        api(["file", "-b", "--mime-type", "--"].concat(part.map(function (r) { return r.path; })))
          .then(function (out) {
            var lines = out.split("\n").map(function (l) { return l.replace(/\r$/, ""); });
            while (lines.length && lines[lines.length - 1] === "") lines.pop();
            if (lines.length !== part.length) return;
            part.forEach(function (r, idx) { r.binary = !isTextMime(lines[idx].trim()); });
            /* 当前目录仍是这一批，且选中项可能因此变化，重画操作栏 */
            if (state.entries === rows && state.sel.length) renderActions();
          })
          .catch(function () {});
      });
    });
  }

  function listSubdirs(dir, force) {
    /* 命中缓存直接用，树的展开不再单发请求 */
    if (!force && subCache.has(dir)) return Promise.resolve(filterSubdirs(subCache.get(dir)));
    return api(["/bin/sh", "-c", SCRIPT_SUBDIRS, "sh", dir]).then(function (out) {
      var all = out.split("\n").filter(Boolean);
      subCache.set(dir, all);
      return filterSubdirs(all);
    });
  }

  /* 未勾选“显示隐藏项”时，树里也不显示隐藏目录 */
  function filterSubdirs(list) {
    return list.filter(function (n) {
      if (!state.showHidden && n.charAt(0) === ".") return false;
      return true;
    }).sort(cmpName);
  }

  /* 复用同一个 Collator：大目录排序比逐次 localeCompare 快一个量级 */
  var NAME_COLL = (typeof Intl !== "undefined" && Intl.Collator)
    ? new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" })
    : null;

  function cmpName(a, b) {
    return NAME_COLL ? NAME_COLL.compare(a, b) : a.localeCompare(b, "zh-CN", { numeric: true });
  }

  function sortEntries(list) {
    var k = state.sortKey, d = state.sortDir;
    return list.slice().sort(function (a, b) {
      var ad = a.type === "d", bd = b.type === "d";
      if (ad !== bd) return ad ? -1 : 1;
      var r = 0;
      if (k === "size") r = a.size - b.size;
      else if (k === "mtime") r = a.mtime - b.mtime;
      else if (k === "perm") r = a.perm < b.perm ? -1 : (a.perm > b.perm ? 1 : 0);
      else if (k === "owner") r = a.owner < b.owner ? -1 : (a.owner > b.owner ? 1 : 0);
      else if (k === "group") r = a.group < b.group ? -1 : (a.group > b.group ? 1 : 0);
      else r = cmpName(a.name, b.name);
      return r * d;
    });
  }

  /* ------------------------------------------------------------------ */
  /* 提示 / 进度 / 弹窗                                                  */
  /* ------------------------------------------------------------------ */

  function toast(msg, kind) {
    var box = $("#toasts");
    var t = h("div", "toast" + (kind ? " " + kind : ""), msg);
    box.append(t);
    setTimeout(function () { t.classList.add("out"); }, 3400);
    setTimeout(function () { if (t.parentNode) t.remove(); }, 4000);
  }

  function showProgress(text, frac) {
    $("#progress").classList.remove("hidden");
    $("#progress-text").textContent = text + (frac === undefined ? "" : "  " + Math.round(frac * 100) + "%");
    $("#progress-fill").style.width = Math.round((frac || 0) * 100) + "%";
  }

  function hideProgress() {
    $("#progress").classList.add("hidden");
    $("#progress-fill").style.width = "0%";
  }

  /* 当前打开的对话框（同时只允许一个，避免叠加与按键串扰） */
  var closeActiveModal = null;

  function openModal(opts) {
    /* 已有对话框时先关掉，旧 promise 以 null 结束，不留悬挂状态 */
    if (closeActiveModal) closeActiveModal(null);

    return new Promise(function (resolve) {
      var rootEl = $("#modal-root");
      var opener = document.activeElement;
      rootEl.textContent = "";

      var dlg = h("div", "modal");
      var title = h("div", "modal-title", opts.title || "");
      var body = h("div", "modal-body");
      if (opts.body) body.append(opts.body);
      var foot = h("div", "modal-foot");

      var done = false;
      function close(value) {
        if (done) return;
        done = true;
        closeActiveModal = null;
        rootEl.classList.add("hidden");
        rootEl.textContent = "";
        document.removeEventListener("keydown", onKey, true);
        /* 焦点回到打开对话框的元素，键盘操作可以继续 */
        if (opener && opener.focus && document.contains(opener)) {
          try { opener.focus(); } catch (e) { /* ignore */ }
        }
        resolve(value);
      }
      function onKey(ev) {
        if (ev.key === "Escape") {
          /* 阻断同一节点上的其它 keydown 监听，避免顺手清掉列表选中 */
          ev.stopImmediatePropagation();
          ev.preventDefault();
          close(null);
        }
      }
      document.addEventListener("keydown", onKey, true);
      closeActiveModal = close;

      (opts.buttons || []).forEach(function (b) {
        var btn = h("button", "btn" + (b.primary ? " btn-primary" : "") + (b.danger ? " btn-danger" : ""), b.label);
        btn.addEventListener("click", function () {
          var value = b.value;
          if (b.onClick) {
            var r = b.onClick();
            if (r === false) return;
            if (r !== undefined) value = r;
          }
          close(value);
        });
        foot.append(btn);
      });

      body.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter" && ev.target && ev.target.tagName === "INPUT") {
          ev.preventDefault();
          var primary = foot.querySelector(".btn-primary");
          if (primary) primary.click();
        }
      });

      dlg.append(title, body);
      if (foot.children.length) dlg.append(foot);
      rootEl.append(dlg);
      rootEl.classList.remove("hidden");
      if (opts.onMount) opts.onMount(close);
      if (opts.focus) setTimeout(function () { try { opts.focus.focus(); opts.focus.select(); } catch (e) { } }, 30);
    });
  }

  function confirmDialog(title, bodyEl, okLabel, danger) {
    return openModal({
      title: title,
      body: bodyEl,
      buttons: [
        { label: "取消", value: false },
        { label: okLabel || "确定", primary: !danger, danger: !!danger, value: true }
      ]
    }).then(function (v) { return v === true; });
  }

  function askText(title, label, value, placeholder) {
    var wrap = h("div", "field");
    wrap.append(h("label", "field-label", label));
    var input = h("input", "text-input");
    input.type = "text";
    input.name = "fm-text";
    input.autocomplete = "one-time-code";
    input.spellcheck = false;
    input.value = value || "";
    input.placeholder = placeholder || "";
    wrap.append(input);
    return openModal({
      title: title,
      body: wrap,
      focus: input,
      buttons: [
        { label: "取消", value: null },
        {
          label: "确定", primary: true, onClick: function () {
            var v = input.value.trim();
            if (!v) { toast("名称不能为空", "error"); return false; }
            if (v.indexOf("/") >= 0) { toast("名称不能包含 /", "error"); return false; }
            return v;
          }
        }
      ]
    });
  }

  /* ------------------------------------------------------------------ */
  /* 目录树                                                              */
  /* ------------------------------------------------------------------ */

  function createTreeNode(path, name, depth) {
    var wrap = h("div", "tnode");
    var row = h("div", "trow");
    row.style.paddingLeft = (6 + depth * 14) + "px";
    row.title = path;
    var tog = h("span", "ttog");
    var icon = h("span", "ticon", "📁");
    var label = h("span", "tlabel", name);
    row.append(tog, icon, label);
    /* 子节点容器默认收起：预取 / 跟随定位会往很多节点里填子目录，
       少了这个 hidden 就会“填进去即展开”，整棵树层层自动展开 */
    var kids = h("div", "tkids hidden");
    wrap.append(row, kids);

    var node = {
      path: path, name: name, depth: depth, wrap: wrap, row: row, kids: kids,
      tog: tog, expanded: false, loaded: false, children: new Map()
    };
    tog.addEventListener("click", function (ev) { ev.stopPropagation(); toggleNode(node); });
    row.addEventListener("click", function () { selectTreePath(node.path); });
    return node;
  }

  function applySubdirs(node, dirs) {
    node.loaded = true;
    var list = filterSubdirs(dirs || []);
    if (!list.length) {
      node.tog.classList.add("leaf");
      return;
    }
    node.tog.classList.add("has-kids");
    var frag = document.createDocumentFragment();
    list.forEach(function (d) {
      var child = createTreeNode(joinPath(node.path, d), d, node.depth + 1);
      node.children.set(d, child);
      if (!tree.map.has(child.path)) tree.map.set(child.path, child);
      frag.append(child.wrap);
    });
    node.kids.append(frag);
  }

  function expandNode(node) {
    /* 已有子目录缓存（导航时一并取回）就地展开，零请求 */
    if (!node.loaded && !node.pending && subCache.has(node.path)) applySubdirs(node, subCache.get(node.path));

    /* 同一个节点可能被两条路径同时要求展开（例如首屏 buildTree 与 navigate 并行），
       pending 复用同一份请求，避免子目录被追加两次 */
    if (!node.loaded && !node.pending) {
      node.tog.classList.add("busy");
      node.pending = listSubdirs(node.path).catch(function () { return []; }).then(function (dirs) {
        node.tog.classList.remove("busy");
        node.pending = null;
        if (!node.loaded) applySubdirs(node, subCache.get(node.path) || dirs);
      });
    }
    return (node.pending || Promise.resolve()).then(function () {
      node.expanded = true;
      node.kids.classList.remove("hidden");
      node.row.classList.add("open");
    });
  }

  function toggleNode(node) {
    if (node.expanded) {
      node.expanded = false;
      node.kids.classList.add("hidden");
      node.row.classList.remove("open");
      return;
    }
    expandNode(node).catch(function () {});
  }

  function highlightPath(path) {
    tree.map.forEach(function (node, p) {
      node.row.classList.toggle("active", p === path);
    });
  }

  function revealPath(path) {
    if (!tree.rootNode) return Promise.resolve();
    var root = tree.rootPath;
    var prefix = root === "/" ? "/" : root + "/";
    if (path !== root && path.indexOf(prefix) !== 0) return Promise.resolve();

    var node = tree.rootNode;
    var rest = path === root ? [] : path.slice(root === "/" ? 1 : root.length + 1).split("/").filter(Boolean);

    var chain = Promise.resolve();
    rest.forEach(function (seg) {
      chain = chain.then(function () {
        return expandNode(node).then(function () {
          var next = node.children.get(seg);
          if (next) { node = next; return; }
          /* 树里还没这个子目录（例如刚在终端里建好）：先重新同步该层再找一次 */
          return syncTreeDir(node.path).then(function () {
            var again = node.children.get(seg);
            if (again) { node = again; return; }
            throw new Error("stop");
          });
        });
      }).catch(function () { /* 停止向下 */ });
    });
    return chain.then(function () {
      return expandNode(node).catch(function () {});
    }).then(function () {
      highlightPath(node.path);
      scrollTreeToNode(node);
    });
  }

  /* 把目录树滚到当前目录那一行（跟着浏览区走） */
  function scrollTreeToNode(node) {
    var treeEl = $("#tree");
    if (!treeEl || !node || !node.row) return;
    var r = node.row.getBoundingClientRect();
    var c = treeEl.getBoundingClientRect();
    var pad = 8;
    if (r.top < c.top + pad || r.bottom > c.bottom - pad) {
      /* 不在可视范围内：把当前目录那一行滚到树的中部 */
      treeEl.scrollTop += (r.top - c.top) - (c.height - r.height) / 2;
    }
  }

  /* 目录树增量同步：新建 / 粘贴 / 删除子目录后，按真实内容补齐或移除节点 */
  function removeTreeNode(node) {
    if (node.wrap && node.wrap.parentNode) node.wrap.parentNode.removeChild(node.wrap);
    tree.map.delete(node.path);
    node.children.forEach(function (child) { removeTreeNode(child); });
  }

  function syncTreeDir(dirPath) {
    var node = tree.map.get(dirPath);
    if (!node || !node.loaded) return Promise.resolve(null);
    return listSubdirs(dirPath).catch(function () { return null; }).then(function (dirs) {
      if (!dirs) return null;
      var have = new Set(dirs);

      node.children.forEach(function (child, name) {
        if (!have.has(name)) {
          removeTreeNode(child);
          node.children.delete(name);
        }
      });

      if (!dirs.length) {
        if (!node.children.size) {
          node.tog.classList.remove("has-kids");
          node.tog.classList.add("leaf");
          node.kids.textContent = "";
        }
        return null;
      }
      node.tog.classList.remove("leaf");
      node.tog.classList.add("has-kids");

      var frag = document.createDocumentFragment();
      dirs.forEach(function (d) {
        if (node.children.has(d)) return;
        var child = createTreeNode(joinPath(node.path, d), d, node.depth + 1);
        node.children.set(d, child);
        if (!tree.map.has(child.path)) tree.map.set(child.path, child);
        frag.append(child.wrap);
      });
      if (frag.childNodes.length) {
        node.kids.append(frag);
        /* 新增节点按名称重新排序，跟初始加载的顺序保持一致 */
        var arr = [].slice.call(node.kids.children);
        arr.sort(function (a, b) {
          var la = a.querySelector(".tlabel"), lb = b.querySelector(".tlabel");
          return (la ? la.textContent : "").localeCompare(lb ? lb.textContent : "", "zh");
        });
        arr.forEach(function (el) { node.kids.append(el); });
      }
      return null;
    });
  }

  function buildTree(rootPath) {
    tree.rootPath = rootPath;
    tree.map = new Map();
    tree.rootNode = null;
    var container = $("#tree");
    container.textContent = "";

    var label = rootPath === "/" ? "/  （根）" : rootPath;
    var rootNode = createTreeNode(rootPath, label, 0);
    tree.rootNode = rootNode;
    tree.map.set(rootPath, rootNode);
    container.append(rootNode.wrap);

    return expandNode(rootNode).then(function () {
      return revealPath(state.cwd);
    }).catch(function () {});
  }

  function selectTreePath(path) {
    navigate(path).catch(function () {});
  }

  /* 重建目录树并保留原来展开的层级（切换“显示隐藏项”时用） */
  function rebuildTreeKeepingExpanded() {
    var expanded = [];
    tree.map.forEach(function (node, p) {
      if (p !== tree.rootPath && node.expanded) expanded.push(p);
    });
    expanded.sort(function (a, b) { return a.length - b.length; });

    return buildTree(tree.rootPath || state.root).then(function () {
      var chain = Promise.resolve();
      expanded.forEach(function (p) {
        chain = chain.then(function () {
          var n = tree.map.get(p);
          if (n && !n.expanded) return expandNode(n);
        });
      });
      return chain;
    }).then(function () {
      highlightPath(state.cwd);
    }).catch(function () {});
  }

  /* ------------------------------------------------------------------ */
  /* 渲染                                                                */
  /* ------------------------------------------------------------------ */

  /* 侧栏顶部：显示当前完整路径（可选中 / 复制） */
  function renderCwdPath() {
    var box = $("#cwd-path");
    if (!box) return;
    box.textContent = state.cwd;
    box.title = state.cwd;
  }

  function copyPath() {
    var text = state.cwd;
    function done() { toast("已复制路径：" + text); }
    function fallback() {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      ta.style.opacity = "0";
      document.body.append(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      ta.remove();
      if (ok) done();
      else toast("复制失败，可在路径上选中后手动复制", "error");
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(fallback);
    } else {
      fallback();
    }
  }

  function renderCrumbs() {
    var box = $("#crumbs");
    box.textContent = "";
    var parts = state.cwd.split("/").filter(Boolean);
    var acc = "";

    var rootCrumb = h("span", "crumb" + (state.cwd === "/" ? " current" : ""), "/");
    rootCrumb.addEventListener("click", function () { navigate("/"); });
    box.append(rootCrumb);

    parts.forEach(function (seg, i) {
      acc += "/" + seg;
      var target = acc;
      box.append(h("span", "crumb-sep", "›"));
      var c = h("span", "crumb" + (i === parts.length - 1 ? " current" : ""), seg);
      if (i !== parts.length - 1) {
        c.addEventListener("click", function () { navigate(target); });
      }
      box.append(c);
    });
  }

  /* 目录统计信息：只在状态栏左侧显示一行 */
  function metaSummary() {
    if (state.denied) {
      return "⚠ 当前账号没有该目录的读取权限（需要以管理员身份登录 Cockpit，或该账号加入 sudo 组）";
    }
    var dirs = 0, files = 0, total = 0;
    state.entries.forEach(function (e) {
      if (e.type === "d") dirs++; else { files++; total += e.size; }
    });
    var hiddenCount = 0;
    if (!state.showHidden) {
      state.entries.forEach(function (e) { if (e.name.charAt(0) === ".") hiddenCount++; });
    }
    var txt = "目录 " + dirs + " 个 · 文件 " + files + " 个 · 文件总大小 " + fmtSize(total);
    if (hiddenCount) txt += " · 已隐藏 " + hiddenCount + " 个隐藏项";
    if (state.filter) txt += " · 筛选：“" + state.filter + "”";
    return txt;
  }

  /* 一次渲染里 visibleEntries 会被多处调用（行渲染 / 操作栏 / 状态栏），
     缓存排序与筛选结果，状态没变就直接复用，避免大目录反复排序 */
  var visCache = { src: null, filter: null, hidden: null, key: null, dir: null, list: null };

  function visibleEntries() {
    if (visCache.src === state.entries && visCache.filter === state.filter &&
        visCache.hidden === state.showHidden && visCache.key === state.sortKey &&
        visCache.dir === state.sortDir) {
      return visCache.list;
    }
    var f = state.filter.toLowerCase();
    var list = sortEntries(state.entries).filter(function (e) {
      if (!state.showHidden && e.name.charAt(0) === ".") return false;
      if (f && e.name.toLowerCase().indexOf(f) < 0) return false;
      return true;
    });
    visCache = {
      src: state.entries, filter: state.filter, hidden: state.showHidden,
      key: state.sortKey, dir: state.sortDir, list: list
    };
    return list;
  }

  /* 整表一次落地：先拼字符串再 innerHTML，比逐格建 DOM 快一个量级；
     行事件统一挂在 tbody 上做代理，几千行也只注册一次监听 */
  var rowsToken = 0;
  var rowIndex = new Map();   // path -> entry（事件代理按 data-path 反查）

  function rowHtml(e, picked) {
    var on = picked.has(e.path);
    var cls = "row" + (e.type === "d" ? " dir" : "") + (on ? " sel" : "");
    return '<tr class="' + cls + '" data-path="' + esc(e.path) + '">' +
      '<td class="col-chk"><input type="checkbox" class="rowchk"' + (on ? " checked" : "") +
        ' aria-label="选择 ' + esc(e.name) + '"></td>' +
      '<td class="col-name"><span class="ficon">' + iconFor(e) + '</span>' +
        '<span class="fname">' + esc(e.name) + "</span>" +
        (e.type === "l" && e.link ? '<span class="flink"> → ' + esc(e.link) + "</span>" : "") + "</td>" +
      '<td class="col-size mono">' + (e.type === "d" ? "—" : esc(fmtSize(e.size))) + "</td>" +
      '<td class="col-time">' + esc(fmtTime(e.mtime)) + "</td>" +
      '<td class="col-perm mono">' + esc(e.perm) + "</td>" +
      '<td class="col-owner">' + esc(e.owner) + "</td>" +
      '<td class="col-group">' + esc(e.group) + "</td></tr>";
  }

  function renderRows() {
    var token = ++rowsToken;
    var tbody = $("#rows");
    tbody.textContent = "";

    var list = visibleEntries();
    rowIndex = new Map();
    if (!list.length) {
      var tre = h("tr");
      var tde = h("td", "empty");
      tde.colSpan = 7;
      if (state.denied) tde.textContent = "没有读取该目录的权限";
      else if (!state.entries.length) tde.textContent = "空目录";
      else if (state.filter) tde.textContent = "没有匹配当前筛选条件的项目";
      else if (!state.showHidden && state.entries.some(function (e) { return e.name.charAt(0) === "."; })) {
        tde.textContent = "该目录只有隐藏项，勾选「显示隐藏项」查看";
      } else tde.textContent = "没有匹配当前筛选条件的项目";
      tre.append(tde);
      tbody.append(tre);
      syncSelectAll();
      return;
    }

    var picked = new Set(state.sel);
    list.forEach(function (e) { rowIndex.set(e.path, e); });

    /* 常规目录一次渲染完；上千项的超长目录才分块，避免一帧塞太多节点 */
    if (list.length <= 2500) {
      tbody.innerHTML = list.map(function (e) { return rowHtml(e, picked); }).join("");
      syncSelectAll();
      return;
    }

    var i = 0, CHUNK = 1200;
    function pump() {
      if (token !== rowsToken) return;
      var end = Math.min(i + CHUNK, list.length);
      var buf = [];
      for (; i < end; i++) buf.push(rowHtml(list[i], picked));
      tbody.insertAdjacentHTML("beforeend", buf.join(""));
      if (i < list.length) setTimeout(pump, 0);
      else syncSelectAll();
    }
    pump();
    syncSelectAll();
  }

  /* ---------------- 选中：单选 / ctrl 多选 / shift 连选 ---------------- */

  function selectedEntries() {
    var picked = new Set(state.sel);
    return visibleEntries().filter(function (e) { return picked.has(e.path); });
  }

  function setSelection(paths, anchor) {
    state.sel = paths.slice();
    if (anchor !== undefined) state.anchor = anchor;
    else if (paths.length === 1) state.anchor = paths[0];
    else if (!paths.length) state.anchor = null;
    paintSelection();
  }

  function toggleSelect(path, shift) {
    if (shift && state.anchor) { selectRange(path); return; }
    var i = state.sel.indexOf(path);
    if (i >= 0) state.sel.splice(i, 1);
    else state.sel.push(path);
    state.anchor = path;
    paintSelection();
  }

  function selectRange(path) {
    var list = visibleEntries().map(function (e) { return e.path; });
    var from = list.indexOf(state.anchor || path);
    var to = list.indexOf(path);
    if (from < 0 || to < 0) { setSelection([path]); return; }
    var a = Math.min(from, to), b = Math.max(from, to);
    setSelection(list.slice(a, b + 1), state.anchor || path);
  }

  function syncSelectAll() {
    var all = $("#chk-all");
    if (!all) return;
    /* 只统计当前可见项里的选中数量，筛掉被隐藏/筛选出去的选中项影响 */
    var list = visibleEntries();
    var vis = list.length;
    var picked = new Set(state.sel);
    var n = 0;
    list.forEach(function (e) { if (picked.has(e.path)) n++; });
    all.checked = vis > 0 && n === vis;
    all.indeterminate = vis > 0 && n > 0 && n < vis;
  }

  function paintSelection() {
    var picked = new Set(state.sel);
    $$("#rows tr.row").forEach(function (tr) {
      var on = picked.has(tr.dataset.path);
      tr.classList.toggle("sel", on);
      var c = tr.querySelector(".rowchk");
      if (c) c.checked = on;
    });
    syncSelectAll();
    renderActions();
    renderStatus();
  }

  /* ---------------- 操作栏：单选给全部可用操作，多选只给批量操作 ---------------- */

  function renderActions() {
    var box = $("#acts");
    box.textContent = "";
    var sel = selectedEntries();
    var readonly = state.denied;

    function add(name, title, fn, cls, disabled) {
      var b = iconBtn(name, title, fn, cls);
      if (disabled || readonly) {
        b.disabled = true;
        b.title = title;
      }
      box.append(b);
      return b;
    }

    /* 粘贴紧跟剪切之后 */
    function addPaste() {
      var b = iconBtn("paste", "粘贴到当前目录", function () { pasteClip(); });
      if (!state.clip || readonly) b.disabled = true;
      box.append(b);
      return b;
    }

    /* 竖线分隔 */
    function addSep() {
      box.append(h("span", "act-sep"));
    }

    if (sel.length > 1) {
      add("copy", "复制 " + sel.length + " 项", function () { setClip(sel, "copy"); });
      add("cut", "剪切 " + sel.length + " 项", function () { setClip(sel, "cut"); });
      addPaste();
      add("trash", "删除 " + sel.length + " 项", function () { deleteEntries(sel); }, "danger");
      return;
    }

    if (sel.length === 1) {
      var e = sel[0];
      add("copy", "复制", function () { setClip([e], "copy"); });
      add("cut", "剪切", function () { setClip([e], "cut"); });
      addPaste();
      add("rename", "重命名", function () { renameEntry(e); });
      add("download", e.type === "d" ? "打包下载（tar.gz）" : "下载到本地", function () { downloadEntry(e); });
      if (e.type !== "d" && !e.binary) {
        add("edit", "编辑文件", function () { openEntry(e); });
      }
      add("trash", "删除", function () { deleteEntries([e]); }, "danger");
      addSep();
      add("perm", "修改权限 / 属主", function () { permDialog(e); });
      add("info", "属性", function () { propsDialog(e); });
      addSep();
      return;
    }

    /* 什么都没选：占位按钮，避免操作栏高度跳动 */
    add("copy", "复制", function () { }, null, true);
    add("cut", "剪切", function () { }, null, true);
    addPaste();
    add("rename", "重命名", function () { }, null, true);
    add("download", "下载", function () { }, null, true);
    add("trash", "删除", function () { }, "danger", true);
    addSep();
    add("perm", "修改权限 / 属主", function () { }, null, true);
    add("info", "属性", function () { }, null, true);
    addSep();
  }

  function renderSortIndicators() {
    $$(".ftable thead th[data-sort]").forEach(function (th) {
      var key = th.dataset.sort;
      var base = th.dataset.label || th.textContent.replace(/[ ▲▼]+$/, "");
      th.dataset.label = base;
      if (key === state.sortKey) {
        th.textContent = base + (state.sortDir > 0 ? " ▲" : " ▼");
      } else {
        th.textContent = base;
      }
    });
  }

  function renderStatus() {
    var box = $("#statusbar");
    box.textContent = "";
    /* 左侧：目录 / 文件 / 总大小 统计（原第二行信息） */
    box.append(h("span", "sb-meta" + (state.denied ? " deny" : ""), metaSummary()));

    /* 中间：已选 + 剪贴板 */
    var mid = h("div", "sb-mid");
    if (state.sel.length === 1) {
      var one = selectedEntries()[0];
      if (one) mid.append(h("span", null, "已选：" + one.name));
    } else if (state.sel.length > 1) {
      mid.append(h("span", null, "已选 " + state.sel.length + " 项"));
    }
    if (state.clip) {
      var n = state.clip.paths.length;
      mid.append(h("span", null, "剪贴板：" + (state.clip.mode === "cut" ? "剪切 " : "复制 ")
        + (n === 1 ? baseName(state.clip.paths[0]) : n + " 项")));
    }
    box.append(mid);
    box.append(h("span", "sb-ver", "文件管理器 v" + APP_VERSION));
  }

  function render() {
    renderCwdPath();
    renderCrumbs();
    renderRows();
    renderActions();
    renderStatus();
    renderSortIndicators();
  }

  /* ------------------------------------------------------------------ */
  /* 导航                                                                */
  /* ------------------------------------------------------------------ */

  function navigate(dir, keepFilter) {
    var clean = String(dir || "/");
    state.cwd = clean.length > 1 ? clean.replace(/\/+$/, "") : "/";
    if (state.cwd === "") state.cwd = "/";
    if (!keepFilter) {
      state.filter = "";
      $("#filter").value = "";
    }
    state.sel = [];
    state.anchor = null;
    state.denied = false;

    /* 刚看过的目录先用缓存秒开（随后同一个请求拿到最新结果再校正），
       来回切换目录不再每次都先白屏再等结果 */
    var hit = dirCache.get(state.cwd);
    if (hit && Date.now() - hit.at < DIR_PAINT_TTL) {
      state.entries = hit.rows;
      state.denied = !!hit.denied;
      render();
    } else {
      $("#statusbar").textContent = "加载中…";
    }

    /* 列表和目录树共用同一次请求：祖先目录的子目录随列表一起回来，
       因此树跟随不再额外发请求，整次导航只有一次进程往返 */
    return load().then(function () {
      return revealPath(state.cwd);
    });
  }

  /* 加载序号：连点目录时只让最后一次请求的结果落地，避免旧响应覆盖新目录 */
  var loadToken = 0;

  function load(force) {
    var token = ++loadToken;
    var dir = state.cwd;
    var need = ancestorPaths(dir).filter(function (d) { return force || !subCache.has(d); });
    state.loading = true;
    return listNav(dir, need, force).then(function (res) {
      /* 缓存与树的补齐不看 token：数据本身对任何位置都有效 */
      Object.keys(res.subs).forEach(function (p) { primeSubdirs(p, res.subs[p]); });
      dirCache.set(dir, { rows: res.rows, at: Date.now(), denied: false });
      if (token !== loadToken) return;
      state.entries = res.rows;
      state.denied = false;
    }).catch(function (err) {
      var denied = !!err.denied || /Permission denied|权限/i.test(errText(err));
      if (err.subs) Object.keys(err.subs).forEach(function (p) { primeSubdirs(p, err.subs[p]); });
      dirCache.set(dir, { rows: [], at: Date.now(), denied: denied });
      if (token !== loadToken) return;
      state.entries = [];
      state.denied = denied;
      /* 权限不足是正常情况（用提示条展示），只有真正的失败才弹错误 */
      if (!denied) toast("读取目录失败：" + errText(err), "error");
    }).then(function () {
      if (token !== loadToken) return;
      state.loading = false;
      /* 刷新后只保留仍然存在的选中项 */
      var alive = {};
      state.entries.forEach(function (e) { alive[e.path] = 1; });
      state.sel = state.sel.filter(function (p) { return alive[p]; });
      if (state.anchor && !alive[state.anchor]) state.anchor = null;
      render();
    });
  }

  /* 增删改之后：缓存作废，强制重新取 */
  function refresh() {
    bustCaches();
    return load(true).then(function () { return revealPath(state.cwd); });
  }

  /* 列表与目录树一起刷新（工具栏按钮和 F5 共用） */
  function refreshAll() {
    bustCaches();
    return Promise.all([load(true), rebuildTreeKeepingExpanded()]).then(function () {
      return revealPath(state.cwd);
    });
  }

  function openEntry(e) {
    if (e.type === "d") return navigate(e.path);
    if (e.type === "l") {
      return statPath(e.path).then(function (st) {
        if (/directory/.test(st.kind)) return navigate(e.path);
        return openEditor(e);
      }).catch(function () { return openEditor(e); });
    }
    return openEditor(e);
  }

  /* ------------------------------------------------------------------ */
  /* 编辑器                                                              */
  /* ------------------------------------------------------------------ */

  function openEditor(e) {
    if (e.size > TEXT_LIMIT) {
      toast("文件 " + fmtSize(e.size) + " 超出文本编辑上限（" + fmtSize(TEXT_LIMIT) + "），请下载后编辑", "warn");
      return Promise.resolve();
    }
    showProgress("读取 " + e.name, 0.2);
    return readBytes(e.path, function (done, total) {
      showProgress("读取 " + e.name, total ? (0.2 + 0.7 * done / total) : 0.9);
    }).then(function (bytes) {
      hideProgress();
      var binary = false;
      var probe = Math.min(bytes.length, 8192);
      for (var i = 0; i < probe; i++) {
        if (bytes[i] === 0) { binary = true; break; }
      }

      editorState.path = e.path;
      $("#editor-title").textContent = e.name;
      $("#editor-path").textContent = e.path + "  ·  " + fmtSize(bytes.length);
      var ta = $("#editor-text");
      var note = $("#editor-note");
      var saveBtn = $("#editor-save");

      if (binary) {
        ta.value = "";
        ta.classList.add("hidden");
        note.classList.remove("hidden");
        note.textContent = "二进制文件（含不可打印字符），不支持文本编辑，可下载后处理。";
        saveBtn.disabled = true;
      } else {
        ta.classList.remove("hidden");
        note.classList.add("hidden");
        ta.value = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        ta.scrollTop = 0;
        ta.setSelectionRange(0, 0);
        saveBtn.disabled = false;
      }
      $("#editor").classList.remove("hidden");
      if (!binary) setTimeout(function () { try { ta.focus(); } catch (err) { } }, 40);
    }).catch(function (err) {
      hideProgress();
      toast("读取失败：" + errText(err), "error");
    });
  }

  function closeEditor() {
    $("#editor").classList.add("hidden");
    $("#editor-text").value = "";
    editorState.path = null;
  }

  function saveEditor() {
    if (!editorState.path) return Promise.resolve();
    var btn = $("#editor-save");
    btn.disabled = true;
    showProgress("保存中…", 0.5);
    var text = $("#editor-text").value;
    return writeBytes(editorState.path, new TextEncoder().encode(text)).then(function () {
      hideProgress();
      btn.disabled = false;
      toast("已保存 " + baseName(editorState.path), "ok");
      return refresh();
    }).catch(function (err) {
      hideProgress();
      btn.disabled = false;
      toast("保存失败：" + errText(err), "error");
    });
  }

  /* ------------------------------------------------------------------ */
  /* 操作                                                                */
  /* ------------------------------------------------------------------ */

  /* 复制 / 剪切：所有操作都在行内图标里直接触发，不再弹「更多」菜单 */
  function setClip(list, mode) {
    var paths = (list || []).map(function (e) { return e.path; }).filter(Boolean);
    if (!paths.length) return null;
    state.clip = { mode: mode, paths: paths };
    var who = paths.length === 1 ? baseName(paths[0]) : paths.length + " 项";
    toast((mode === "cut" ? "已剪切 " : "已复制 ") + who + "，请到目标目录粘贴", "ok");
    render();
    return null;
  }

  function renameEntry(e) {
    return askText("重命名", "新名称（不含路径）", e.name).then(function (val) {
      if (!val || val === e.name) return null;
      var dst = joinPath(parentPath(e.path), val);
      return pathExists(dst).then(function (exists) {
        if (exists) { toast("目标名称已存在", "error"); return null; }
        return api(["mv", "--", e.path, dst]).then(function () {
          toast("已重命名", "ok");
          if (editorState.path === e.path) closeEditor();
          return refresh();
        }).catch(function (err) {
          toast("重命名失败：" + errText(err), "error");
        });
      });
    });
  }

  function deleteEntries(list) {
    var items = (list || []).filter(function (e) { return e.path !== "/"; });
    if (!items.length) { toast("不能删除根目录", "error"); return Promise.resolve(); }
    var hasDir = items.some(function (e) { return e.type === "d"; });
    var wrap = h("div");
    wrap.append(h("p", null, items.length === 1
      ? "确定要删除以下项目吗？该操作不可撤销。"
      : "确定要删除以下 " + items.length + " 个项目吗？该操作不可撤销。"));
    var ul = h("div", "del-list");
    items.slice(0, 30).forEach(function (e) { ul.append(h("div", "mono", e.path)); });
    if (items.length > 30) ul.append(h("div", "mono", "… 其余 " + (items.length - 30) + " 项"));
    wrap.append(ul);
    if (hasDir) wrap.append(h("p", "hint", "目录会被递归删除（rm -rf）。"));

    return confirmDialog("删除确认", wrap, "删除", true).then(function (ok) {
      if (!ok) return null;
      var failed = [], done = 0;
      function step(i) {
        if (i >= items.length) {
          if (failed.length) toast("已删除 " + done + " 项，" + failed.length + " 项失败（" + failed[0] + "）", "error");
          else toast("已删除 " + done + " 项", "ok");
          items.forEach(function (e) { if (editorState.path === e.path) closeEditor(); });
          return refresh().then(function () {
            var dirs = [];
            items.forEach(function (e) {
              var d = parentPath(e.path);
              if (dirs.indexOf(d) < 0) dirs.push(d);
            });
            return Promise.all(dirs.map(function (p) { return syncTreeDir(p); }));
          });
        }
        return api(["rm", "-rf", "--", items[i].path]).then(function () {
          done++;
          return step(i + 1);
        }).catch(function (err) {
          failed.push(items[i].name + "：" + errText(err));
          return step(i + 1);
        });
      }
      return step(0);
    });
  }

  function permDialog(e) {
    var cleanOctal = /^[0-7]{1,4}$/.test(e.octal || "") ? e.octal : "";
    var numeric = parseInt(cleanOctal, 8);
    if (isNaN(numeric)) numeric = 0;
    /* 特殊位（setuid / setgid / sticky）不提供给用户修改，但应用时原样保留 */
    var specialBits = numeric & 3584;      // 07000
    var baseBits = numeric & 511;          // 0777

    var wrap = h("div", "perm-form");
    var grid = h("div", "perm-grid");
    var boxes = {};
    var whoList = [["u", "属主"], ["g", "属组"], ["o", "其他"]];
    var permBits = [["r", 4], ["w", 2], ["x", 1]];

    whoList.forEach(function (who, wi) {
      var rowEl = h("div", "perm-row");
      rowEl.append(h("span", "perm-label", who[1]));
      permBits.forEach(function (pb) {
        var shift = (2 - wi) * 3;
        var id = who[0] + pb[0];
        var lab = h("label", "perm-chk");
        var input = document.createElement("input");
        input.type = "checkbox";
        input.checked = (baseBits & (pb[1] << shift)) !== 0;
        lab.append(input, h("span", null, pb[0]));
        rowEl.append(lab);
        boxes[id] = { el: input, value: pb[1] << shift };
      });
      grid.append(rowEl);
    });

    var line = h("div", "perm-row-line");
    line.append(h("span", "perm-label", "八进制"));
    var octal = h("input", "mode-input");
    octal.type = "text";
    octal.name = "fm-octal-mode";
    octal.autocomplete = "one-time-code";
    octal.inputMode = "numeric";
    octal.maxLength = 3;
    octal.value = ("000" + baseBits.toString(8)).slice(-3);
    line.append(octal);

    /* 属主 / 属组与权限合并到同一个对话框里 */
    var ownRow = h("div", "perm-row");
    ownRow.append(h("span", "perm-label", "属主"));
    var ownIn = h("input", "text-input");
    ownIn.type = "text";
    ownIn.name = "fm-owner";
    ownIn.autocomplete = "one-time-code";
    ownIn.spellcheck = false;
    ownIn.value = e.owner || "";
    ownIn.setAttribute("list", "dl-pm-user");
    ownIn.title = "留空表示不改属主";
    var dlU = document.createElement("datalist");
    dlU.id = "dl-pm-user";
    ownRow.append(ownIn, dlU);

    var grpRow = h("div", "perm-row");
    grpRow.append(h("span", "perm-label", "属组"));
    var grpIn = h("input", "text-input");
    grpIn.type = "text";
    grpIn.name = "fm-group";
    grpIn.autocomplete = "one-time-code";
    grpIn.spellcheck = false;
    grpIn.value = e.group || "";
    grpIn.setAttribute("list", "dl-pm-group");
    grpIn.title = "留空表示不改属组";
    var dlG = document.createElement("datalist");
    dlG.id = "dl-pm-group";
    grpRow.append(grpIn, dlG);

    var recursive = document.createElement("input");
    recursive.type = "checkbox";
    var recLabel = h("label", "perm-chk");
    recLabel.append(recursive, h("span", null, "递归应用到子项（权限与属主同时生效）"));

    wrap.append(grid, line, ownRow, grpRow, recLabel);

    loadAccounts().then(function (res) {
      res[0].forEach(function (n) { var o = document.createElement("option"); o.value = n; dlU.append(o); });
      res[1].forEach(function (n) { var o = document.createElement("option"); o.value = n; dlG.append(o); });
    });

    function fromBoxes() {
      var n = 0;
      Object.keys(boxes).forEach(function (k) { if (boxes[k].el.checked) n += boxes[k].value; });
      var s = n.toString(8);
      while (s.length < 3) s = "0" + s;
      octal.value = s;
    }
    function toBoxes() {
      var n = parseInt(octal.value, 8);
      if (isNaN(n)) return;
      n &= 511;
      Object.keys(boxes).forEach(function (k) {
        boxes[k].el.checked = (n & boxes[k].value) !== 0;
      });
    }
    Object.keys(boxes).forEach(function (k) {
      boxes[k].el.addEventListener("change", fromBoxes);
    });
    octal.addEventListener("change", toBoxes);
    octal.addEventListener("input", function () {
      var v = octal.value.replace(/[^0-7]/g, "").slice(0, 3);
      if (v !== octal.value) octal.value = v;
      toBoxes();
    });

    return openModal({
      title: "修改权限 — " + e.name,
      body: wrap,
      focus: octal,
      buttons: [
        { label: "取消", value: false },
        {
          label: "应用", primary: true, onClick: function () {
            var mode = octal.value.trim();
            if (!/^[0-7]{1,3}$/.test(mode)) { toast("请输入 1~3 位八进制权限，如 644", "error"); return false; }
            /* 用户只能改 777 这部分，特殊位沿用原值 */
            var modeBits = specialBits + (parseInt(mode, 8) & 511);
            var finalMode = modeBits.toString(8);

            var user = ownIn.value.trim();
            var group = grpIn.value.trim();
            var changed = user !== (e.owner || "") || group !== (e.group || "");
            if (changed && !user && !group) { toast("属主和属组不能都为空", "error"); return false; }

            function chmodArgs() {
              var a = ["chmod"];
              if (recursive.checked) a.push("-R");
              a.push(finalMode, "--", e.path);
              return a;
            }
            function chownArgs(spec) {
              var a = ["chown"];
              if (recursive.checked) a.push("-R");
              a.push(spec, "--", e.path);
              return a;
            }

            var job = api(chmodArgs());
            if (changed) {
              var spec = user + ":" + group;
              job = job.then(function () { return api(chownArgs(spec)); });
            }
            job.then(function () {
              var shown = specialBits ? (finalMode + "（含原有特殊位）") : finalMode;
              toast(changed
                ? ("权限 " + shown + "、属主 " + user + ":" + group + " 已更新")
                : ("权限已更新为 " + shown), "ok");
              refresh();
            }).catch(function (err) {
              toast("修改失败：" + errText(err), "error");
            });
            return true;
          }
        }
      ]
    });
  }

  var cacheUsers = null;
  var cacheGroups = null;
  function loadAccounts() {
    var pUser = cacheUsers ? Promise.resolve(cacheUsers) : api(["getent", "passwd"]).then(function (out) {
      cacheUsers = out.split("\n").filter(Boolean).map(function (l) { return l.split(":")[0]; });
      return cacheUsers;
    }).catch(function () { cacheUsers = []; return cacheUsers; });
    var pGroup = cacheGroups ? Promise.resolve(cacheGroups) : api(["getent", "group"]).then(function (out) {
      cacheGroups = out.split("\n").filter(Boolean).map(function (l) { return l.split(":")[0]; });
      return cacheGroups;
    }).catch(function () { cacheGroups = []; return cacheGroups; });
    return Promise.all([pUser, pGroup]);
  }

  function propsDialog(e) {
    return statFull(e.path).then(function (st) {
      var table = h("table", "kv");
      var rows = [
        ["路径", st.path],
        ["类型", st.kind],
        ["大小", fmtSize(st.size) + "（" + st.size + " 字节）"],
        ["权限", st.mode + "  " + e.perm],
        ["属主", st.owner],
        ["属组", st.group],
        ["inode", st.inode],
        ["硬链接数", st.links],
        ["修改时间", st.mtime],
        ["访问时间", st.atime],
        ["状态变更", st.ctime]
      ];
      if (e.link) rows.push(["链接目标", e.link]);
      rows.forEach(function (r) {
        var tr = h("tr");
        tr.append(h("td", null, r[0]), h("td", "mono", r[1]));
        table.append(tr);
      });
      return openModal({
        title: "属性 — " + e.name,
        body: table,
        buttons: [{ label: "关闭", primary: true, value: true }]
      });
    }).catch(function (err) {
      toast("读取属性失败：" + errText(err), "error");
    });
  }

  function uniquePath(p) {
    return pathExists(p).then(function (exists) {
      if (!exists) return p;
      var dir = parentPath(p);
      var name = baseName(p);
      var dot = name.lastIndexOf(".");
      var stem = dot > 0 ? name.slice(0, dot) : name;
      var ext = dot > 0 ? name.slice(dot) : "";

      var tryNext = function (i) {
        if (i > 400) return joinPath(dir, stem + " (" + Date.now() + ")" + ext);
        var cand = joinPath(dir, stem + " (" + i + ")" + ext);
        return pathExists(cand).then(function (ex) {
          return ex ? tryNext(i + 1) : cand;
        });
      };
      return tryNext(1);
    });
  }

  function pasteClip() {
    if (!state.clip) return Promise.resolve();
    var paths = state.clip.paths.slice();
    var mode = state.clip.mode;
    var srcDirs = (mode === "cut" ? paths.map(parentPath) : []);
    /* 粘贴目标固定在触发时所在目录，粘贴过程中切换目录不会写错地方 */
    var destDir = state.cwd;
    var done = 0, skipped = 0, failed = [];

    function one(src) {
      /* 剪切到原目录等于没动，直接跳过（否则会被当成“重名”改名为 name (1)） */
      if (mode === "cut" && parentPath(src) === destDir) {
        skipped++;
        return Promise.resolve();
      }
      var dst = joinPath(destDir, baseName(src));
      return uniquePath(dst).then(function (target) {
        return api(mode === "copy" ? ["cp", "-a", "--", src, target] : ["mv", "--", src, target]);
      }).then(function () { done++; }).catch(function (err) { failed.push(baseName(src) + "：" + errText(err)); });
    }

    function step(i) {
      if (i >= paths.length) {
        var extra = skipped ? "，" + skipped + " 项已在目标目录被跳过" : "";
        if (failed.length) toast("已粘贴 " + done + " 项" + extra + "，" + failed.length + " 项失败（" + failed[0] + "）", "error");
        else if (!done && skipped) toast("剪切的项目已经在当前目录，无需粘贴", "warn");
        else toast((mode === "copy" ? "已复制 " : "已移动 ") + done + " 项到 " + destDir + extra, "ok");
        if (mode === "cut") state.clip = null;
        return refresh().then(function () {
          return syncTreeDir(destDir).then(function () {
            if (!srcDirs.length) return null;
            return Promise.all(srcDirs.filter(function (p, i) { return srcDirs.indexOf(p) === i; })
              .map(function (p) { return syncTreeDir(p); }));
          });
        });
      }
      return one(paths[i]).then(function () { return step(i + 1); });
    }
    return step(0);
  }

  function newFolder() {
    return askText("新建文件夹", "文件夹名称", "").then(function (name) {
      if (!name) return null;
      var p = joinPath(state.cwd, name);
      return pathExists(p).then(function (exists) {
        if (exists) { toast("同名项目已存在", "error"); return null; }
        return api(["mkdir", "--", p]).then(function () {
          toast("已创建 " + name, "ok");
          return refresh().then(function () { return syncTreeDir(state.cwd); });
        }).catch(function (err) {
          toast("创建失败：" + errText(err), "error");
        });
      });
    });
  }

  function newFile() {
    return askText("新建文件", "文件名称", "").then(function (name) {
      if (!name) return null;
      var p = joinPath(state.cwd, name);
      return pathExists(p).then(function (exists) {
        if (exists) { toast("同名项目已存在", "error"); return null; }
        return api(["touch", "--", p]).then(function () {
          toast("已创建 " + name, "ok");
          return refresh().then(function () {
            var entry = state.entries.filter(function (x) { return x.path === p; })[0];
            if (entry) return openEditor(entry);
            return null;
          });
        }).catch(function (err) {
          toast("创建失败：" + errText(err), "error");
        });
      });
    });
  }

  function uploadFiles(files) {
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) return Promise.resolve();
    /* 目标目录在开始上传时就定住，上传过程中切换目录不会写错地方 */
    var destDir = state.cwd;

    var chain = Promise.resolve();
    list.forEach(function (f) {
      chain = chain.then(function () {
        if (f.size > UPLOAD_LIMIT) {
          toast(f.name + " 超过 " + fmtSize(UPLOAD_LIMIT) + " 上传上限", "error");
          return null;
        }
        var start = Date.now();
        showProgress("上传 " + f.name, 0.1);
        return f.arrayBuffer().then(function (buf) {
          showProgress("上传 " + f.name + "（写盘）", 0.4);
          return uniquePath(joinPath(destDir, f.name)).then(function (target) {
            return writeBytes(target, new Uint8Array(buf)).then(function () {
              showProgress("上传 " + f.name, 1);
              toast("已上传 " + f.name + "（" + fmtSize(f.size) + "，" +
                Math.max(1, Math.round((Date.now() - start) / 1000)) + "s）", "ok");
            });
          });
        }).catch(function (err) {
          toast("上传 " + f.name + " 失败：" + errText(err), "error");
        }).then(function () {
          hideProgress();
        });
      });
    });
    return chain.then(function () {
      return refresh().then(function () { return syncTreeDir(destDir); });
    });
  }

  /* ------------------------------------------------------------------ */
  /* 根目录切换                                                          */
  /* ------------------------------------------------------------------ */

  function buildLocMenu(mounts) {
    if (mounts) state.mounts = mounts;
    var menu = $("#loc-menu");
    if (!menu) return;
    menu.textContent = "";

    function group(label, items) {
      var g = h("div", "loc-group");
      g.append(h("div", "loc-group-label", label));
      items.forEach(function (it) {
        var row = h("div", "loc-item" + (it.value === state.cwd ? " current" : ""), it.label);
        row.setAttribute("role", "option");
        row.title = it.value;
        row.addEventListener("click", function () {
          closeLocMenu();
          switchRoot(it.value);
        });
        g.append(row);
      });
      return g;
    }

    var presets = presetRoots();
    var seen = {};
    presets.forEach(function (p) { seen[p] = true; });
    menu.append(group("常用位置", presets.map(function (p) {
      return { value: p, label: p === homeDir ? p + "  （用户目录）" : p };
    })));

    var mountsItems = (state.mounts || []).filter(function (m) { return !seen[m.target]; })
      .map(function (m) { return { value: m.target, label: m.target + "  [" + m.fstype + "]" }; });
    if (mountsItems.length) menu.append(group("挂载点", mountsItems));
  }

  function openLocMenu() {
    var box = $("#cwd-box"), menu = $("#loc-menu");
    if (!box || !menu) return;
    buildLocMenu(null);
    menu.classList.remove("hidden");
    box.classList.add("open");
    box.setAttribute("aria-expanded", "true");
  }

  function closeLocMenu() {
    var box = $("#cwd-box"), menu = $("#loc-menu");
    if (!box || !menu) return;
    menu.classList.add("hidden");
    box.classList.remove("open");
    box.setAttribute("aria-expanded", "false");
  }

  function loadMounts() {
    return api(["findmnt", "-rn", "-o", "TARGET,FSTYPE"]).then(function (out) {
      var list = [];
      out.split("\n").forEach(function (line) {
        var p = line.trim().split(/\s+/);
        if (p.length < 2) return;
        if (MOUNT_SKIP[p[1]]) return;
        if (p[0].indexOf("/snap") === 0 || p[0].indexOf("/var/lib/docker") === 0) return;
        list.push({ target: p[0], fstype: p[1] });
      });
      return list;
    }).catch(function () { return []; });
  }

  /* 切到常用位置 / 挂载点：目录树固定在 /，只换浏览位置并让树跟随过去 */
  function switchRoot(root) {
    var p = root || "/";
    state.root = "/";
    return navigate(p);
  }

  /* ------------------------------------------------------------------ */
  /* 权限检测 / 初始化                                                    */
  /* ------------------------------------------------------------------ */

  function detectPrivilege() {
    var badge = $("#priv-badge");
    /* 只发一次：直接问特权通道是谁，root 就说明 sudo 可用，省掉一次 id -un */
    return api(["id", "-un"], { superuser: "require", err: "message" }).then(function (out) {
      state.sudo = out.trim() === "root";
    }).catch(function () { state.sudo = false; }).then(function () {
      badge.textContent = state.sudo
        ? "管理员权限可用（sudo）"
        : "普通权限 · 系统目录可能只读";
      badge.className = "priv-badge " + (state.sudo ? "ok" : "warn");
      renderStatus();
    });
  }

  function cleanupStale() {
    api(["/bin/sh", "-c",
      'find /var/tmp -maxdepth 1 -name "cockpit-fm-*" -mmin +120 -exec rm -rf {} + 2>/dev/null; ' +
      'find /tmp -maxdepth 1 -name ".cockpit-fm-*" -mmin +120 -exec rm -f {} + 2>/dev/null; true'])
      .catch(function () {});
  }

  /* 首屏之后再做的小任务：它们各自要起进程，先让列目录跑完再说 */
  function deferTasks(fn) {
    if (window.requestIdleCallback) window.requestIdleCallback(function () { fn(); }, { timeout: 1500 });
    else setTimeout(fn, 400);
  }

  /* ---------------------------------------------------------------- */
  /* 空闲预取：首屏画完后，悄悄把常用目录先拉一遍                       */
  /* 之后点进去直接命中缓存，不再等一次进程往返                        */
  /* ---------------------------------------------------------------- */
  var prefetchQueue = [];
  var prefetching = false;

  function idleRun(fn, delay) {
    var go = function () {
      if (document.hidden) { setTimeout(go, 1200); return; }
      fn();
    };
    if (window.requestIdleCallback) window.requestIdleCallback(go, { timeout: delay || 1500 });
    else setTimeout(go, delay || 500);
  }

  function schedulePrefetch(dirs) {
    dirs.forEach(function (d) {
      if (d && prefetchQueue.indexOf(d) < 0) prefetchQueue.push(d);
    });
    idleRun(runPrefetch);
  }

  function runPrefetch() {
    if (prefetching) return;
    var dir = prefetchQueue.shift();
    if (!dir) return;
    var hit = dirCache.get(dir);
    if (hit && Date.now() - hit.at < DIR_TTL) { idleRun(runPrefetch, 1200); return; }
    prefetching = true;
    listNav(dir, [], true).then(function (res) {
      Object.keys(res.subs).forEach(function (p) { primeSubdirs(p, res.subs[p]); });
      dirCache.set(dir, { rows: res.rows, at: Date.now(), denied: false });
    }).catch(function () { }).then(function () {
      prefetching = false;
      idleRun(runPrefetch, 1200);
    });
  }

  /* 单个目录的预取（鼠标掠过时用）：同一个目录不发第二遍 */
  var inflightPrefetch = new Set();

  function prefetchDir(path) {
    if (!path || path === state.cwd || dirCache.has(path) || inflightPrefetch.has(path)) return;
    inflightPrefetch.add(path);
    listNav(path, [], true).then(function (res) {
      Object.keys(res.subs).forEach(function (p) { primeSubdirs(p, res.subs[p]); });
      dirCache.set(path, { rows: res.rows, at: Date.now(), denied: false });
    }).catch(function () { }).then(function () {
      inflightPrefetch.delete(path);
    });
  }

  function prefetchCommon() {
    var dirs = [homeDir, "/etc", "/var", "/tmp", "/home", "/var/log", "/usr", "/usr/bin", "/opt", "/srv"];
    schedulePrefetch(dirs.filter(function (d, i) { return d && d !== state.cwd && dirs.indexOf(d) === i; }));
  }

  function bindEvents() {
    /* 刷新：同时刷新浏览区与左侧目录树 */
    $("#btn-refresh").addEventListener("click", function () {
      refreshAll().catch(function () {});
    });
    $("#btn-newdir").addEventListener("click", function () { newFolder(); });
    $("#btn-newfile").addEventListener("click", function () { newFile(); });

    $("#btn-upload").addEventListener("click", function () { $("#file-input").click(); });
    $("#file-input").addEventListener("change", function (ev) {
      var files = ev.target.files;
      uploadFiles(files).then(function () { ev.target.value = ""; });
    });

    $("#chk-hidden").addEventListener("change", function (ev) {
      state.showHidden = ev.target.checked;
      render();
      /* 目录树跟着一起隐藏 / 显示隐藏目录 */
      rebuildTreeKeepingExpanded().catch(function () {});
    });

    $("#chk-all").addEventListener("change", function (ev) {
      if (ev.target.checked) {
        setSelection(visibleEntries().map(function (e) { return e.path; }), state.anchor);
      } else {
        setSelection([]);
      }
    });

    $("#filter").addEventListener("input", function (ev) {
      state.filter = ev.target.value.trim();
      render();
    });

    /* 列表行事件代理：行是 innerHTML 批量生成的，监听只挂在 tbody 上 */
    $("#rows").addEventListener("click", function (ev) {
      var tr = ev.target && ev.target.closest ? ev.target.closest("tr.row") : null;
      if (!tr || !tr.dataset.path) return;
      var path = tr.dataset.path;
      if (ev.target.classList && ev.target.classList.contains("rowchk")) {
        toggleSelect(path, ev.shiftKey);
        return;
      }
      if (ev.shiftKey) { selectRange(path); return; }
      if (ev.ctrlKey || ev.metaKey) { toggleSelect(path); return; }
      setSelection([path]);
    });

    $("#rows").addEventListener("dblclick", function (ev) {
      var tr = ev.target && ev.target.closest ? ev.target.closest("tr.row") : null;
      if (!tr || !tr.dataset.path) return;
      var e = rowIndex.get(tr.dataset.path);
      if (e) openEntry(e);
    });

    /* 鼠标掠过目录行就顺手把该目录取回来，点进去直接命中缓存 */
    $("#rows").addEventListener("mouseover", function (ev) {
      var tr = ev.target && ev.target.closest ? ev.target.closest("tr.row.dir") : null;
      if (!tr || !tr.dataset.path) return;
      var p = tr.dataset.path;
      if (dirCache.has(p)) return;
      idleRun(function () { prefetchDir(p); }, 600);
    });

    /* 树里掠过节点：顺手取回子目录，展开与跟随都不用再等请求 */
    $("#tree").addEventListener("mouseover", function (ev) {
      var row = ev.target && ev.target.closest ? ev.target.closest(".trow") : null;
      if (!row || !row.title || row.title.charAt(0) !== "/") return;
      var p = row.title;
      if (subCache.has(p)) return;
      idleRun(function () { listSubdirs(p).catch(function () {}); }, 700);
    });

    /* 路径框右侧箭头：展开常用位置下拉 */
    $("#cwd-caret").addEventListener("click", function (ev) {
      ev.stopPropagation();
      if ($("#loc-menu").classList.contains("hidden")) openLocMenu();
      else closeLocMenu();
    });

    document.addEventListener("click", function (ev) {
      var t = ev.target;
      if (t && t.closest && t.closest(".cwd-box-wrap")) return;
      closeLocMenu();
    });

    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape") closeLocMenu();
    });

    $("#btn-path-copy").addEventListener("click", function () { copyPath(); });

    /* 路径上双击选中整段，方便手动复制 */
    $("#cwd-path").addEventListener("dblclick", function () {
      var range = document.createRange();
      range.selectNodeContents(this);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    });

    $$(".ftable thead th[data-sort]").forEach(function (th) {
      th.addEventListener("click", function () {
        var key = th.dataset.sort;
        if (state.sortKey === key) state.sortDir = -state.sortDir;
        else { state.sortKey = key; state.sortDir = 1; }
        render();
      });
    });

    $("#editor-close").addEventListener("click", closeEditor);
    $("#editor-save").addEventListener("click", function () { saveEditor(); });
    $("#editor-download").addEventListener("click", function () {
      if (!editorState.path) return;
      downloadFile(editorState.path, baseName(editorState.path));
    });

    document.addEventListener("keydown", function (ev) {
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") {
        if (!$("#editor").classList.contains("hidden")) {
          ev.preventDefault();
          saveEditor();
        }
      }
      if (ev.key === "Escape") {
        var modalOpen = !$("#modal-root").classList.contains("hidden");
        if (!modalOpen && !$("#editor").classList.contains("hidden")) closeEditor();
        else if (!modalOpen && state.sel.length) setSelection([]);
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "a") {
        var tag = (ev.target && ev.target.tagName) || "";
        var typing = /^(INPUT|TEXTAREA|SELECT)$/.test(tag) || (ev.target && ev.target.isContentEditable);
        if (!typing && $("#editor").classList.contains("hidden")) {
          ev.preventDefault();
          setSelection(visibleEntries().map(function (e) { return e.path; }), state.anchor);
        }
      }
      if (ev.key === "F5" && !ev.ctrlKey) {
        ev.preventDefault();
        /* 与工具栏刷新按钮一致：列表和目录树一起刷 */
        refreshAll().catch(function () {});
      }
    });

    document.addEventListener("dragover", function (ev) { ev.preventDefault(); });
    document.addEventListener("drop", function (ev) {
      ev.preventDefault();
      if (ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files.length) {
        uploadFiles(ev.dataTransfer.files);
      }
    });
  }

  /* 工具栏：图标 + title 文字提示，不出现文字按钮 */
  function applyToolbarIcons() {
    fillButton("cwd-caret", "caret", "选择常用位置 / 挂载点");
    fillButton("btn-path-copy", "copy", "复制当前路径");
    fillButton("btn-refresh", "refresh", "刷新");
    fillButton("btn-newdir", "newfolder", "新建文件夹");
    fillButton("btn-newfile", "newfile", "新建文件");
    fillButton("btn-upload", "upload", "上传文件");
  }

  /* 目录树 / 浏览区之间的可拖动分隔条 */
  function initSplitter() {
    var bar = $("#splitter"), side = $("#sidebar");
    if (!bar || !side) return;

    var MIN = 160, KEY = "fm.sidebarWidth";

    function clamp(w) {
      var max = Math.max(MIN + 40, document.documentElement.clientWidth - 380);
      return Math.max(MIN, Math.min(Math.round(w), max));
    }
    function apply(w, save) {
      var v = clamp(w);
      side.style.width = v + "px";
      side.style.flex = "0 0 " + v + "px";
      if (save) { try { localStorage.setItem(KEY, String(v)); } catch (e) { } }
    }

    var saved = 0;
    try { saved = parseInt(localStorage.getItem(KEY) || "0", 10) || 0; } catch (e) { saved = 0; }
    if (saved) apply(saved, false);

    bar.addEventListener("mousedown", function (ev) {
      ev.preventDefault();
      var startX = ev.clientX;
      var startW = side.getBoundingClientRect().width;
      bar.classList.add("dragging");
      document.body.classList.add("resizing");

      function onMove(e) { apply(startW + (e.clientX - startX), false); }
      function onUp() {
        bar.classList.remove("dragging");
        document.body.classList.remove("resizing");
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        apply(side.getBoundingClientRect().width, true);
      }
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });

    bar.addEventListener("dblclick", function () {
      side.style.width = "";
      side.style.flex = "";
      try { localStorage.removeItem(KEY); } catch (e) { }
    });

    bar.addEventListener("keydown", function (ev) {
      var step = ev.shiftKey ? 32 : 8;
      var w = side.getBoundingClientRect().width;
      if (ev.key === "ArrowLeft") { ev.preventDefault(); apply(w - step, true); }
      else if (ev.key === "ArrowRight") { ev.preventDefault(); apply(w + step, true); }
      else if (ev.key === "Enter") { ev.preventDefault(); side.style.width = ""; side.style.flex = ""; }
    });
    bar.tabIndex = 0;
  }

  /* 按浏览区实际宽度决定显示哪些列（拖分隔条后会自动重算） */
  function initDensity() {
    var app = $("#app"), main = $("#main");
    if (!app || !main) return;

    function calc() {
      var w = main.getBoundingClientRect().width;
      return w >= 990 ? "full"
        : w >= 880 ? "nogroup"
          : w >= 770 ? "noowner"
            : w >= 690 ? "notime"
              : w >= 600 ? "nosize"
                : "min";
    }
    function apply() {
      var d = calc();
      if (app.dataset.density !== d) app.dataset.density = d;
    }
    apply();
    if (typeof ResizeObserver !== "undefined") {
      try { new ResizeObserver(apply).observe(main); } catch (e) { }
    }
    window.addEventListener("resize", apply);
  }

  function init() {
    if (typeof cockpit === "undefined") {
      document.body.textContent = "未检测到 Cockpit 环境，请通过 Cockpit 页面访问本插件。";
      return;
    }
    $("#chk-hidden").checked = state.showHidden;
    applyToolbarIcons();
    initSplitter();
    initDensity();
    bindEvents();

    /* 起点是登录用户的主目录（按 cockpit.user() 解析，不靠 $HOME）；
     注意：目录树始终以 / 为根，主目录只是默认浏览位置，
     否则一旦浏览到主目录之外（比如 /etc），树就没法跟随了 */
    var pStart = resolveHome();

    pStart.then(function (home) {
      homeDir = home || "/";
      state.root = "/";
      state.cwd = homeDir;
      buildLocMenu(null);

      /* 首屏只发一次请求：主目录列表 + 各级祖先的子目录一起回来，
         随后建树与渲染都走缓存，不再有“树和列表各发一次”的重复往返 */
      return load().then(function () {
        return buildTree("/");
      });
    }).catch(function (err) {
      toast("初始化失败：" + errText(err), "error");
    });

    /* 权限检测 / 挂载点 / 清理旧临时件都不影响首屏，排到首屏之后 */
    deferTasks(function () {
      detectPrivilege();
      loadMounts().then(function (mounts) {
        state.mounts = mounts;
        buildLocMenu(null);
      }).catch(function () { });
      cleanupStale();
      /* 常用目录先悄悄取回来，之后点进去就是秒开 */
      prefetchCommon();
    });
  }

  document.addEventListener("DOMContentLoaded", init);
})();