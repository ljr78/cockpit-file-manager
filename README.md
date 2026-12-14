# Cockpit 文件管理插件

为 Debian + Cockpit 写的一个轻量文件管理插件：在 Cockpit 左侧菜单里多出一个「文件管理」页面，左边目录树、右边文件列表，用来直接在浏览器里管理系统文件。

纯前端实现（HTML + CSS + 原生 JS），没有后端服务、没有第三方依赖、不需要重启 Cockpit。所有系统操作都通过 `cockpit.spawn` 以 argv 形式调用（路径不拼进 shell），避免命令注入。

![主界面](preview/main.png)

## 特性

- **默认从用户主目录开始**：打开页面直接进 Cockpit 登录用户的主目录（按 `cockpit.user()` 解析，不是执行通道的 `$HOME`）（地址栏下拉里标注为「用户目录」），目录树仍以 `/` 为根，方便随时跳到系统任意位置。
- **一次请求完成导航**：切换目录时把「当前目录列表」与「各级祖先目录的子目录」合成一次进程调用，目录树的跟随不再单独请求；常用目录在首屏后空闲预取，来回切换基本零等待。
- **目录树 + 文件列表**：左侧目录树惰性加载，可拖动分隔条调整宽度（双击复位），宽度记在本机；右侧表格支持按名称 / 大小 / 修改时间 / 权限 / 属主 / 属组排序与关键字筛选。
- **一个对话框改权限与属主**：`chmod`（rwx 勾选 + 三位八进制输入，只动 777 三组位，setuid/setgid/sticky 不开放修改但应用时原样保留）与 `chown`（属主 / 属组带补全，可填 UID/GID）合并在同一处，可递归应用到子项，留空表示该项不动。
- **多选**：行首复选框、`Ctrl` 点选、`Shift` 连选、表头全选、`Ctrl+A`、`Esc` 清空；单选给全部操作，多选只给复制 / 剪切 / 粘贴 / 删除等批量操作。
- **传输**：上传（多选、拖拽到页面）、下载（文件直接下载，目录自动打包 `.tar.gz`）。不依赖 Cockpit 300+ 已移除的 `cockpit.download`，改用页内 Blob + `a[download]`。
- **内置编辑器**：点文件名从右侧滑出抽屉，可读可改可保存（Ctrl+S）；二进制文件自动转成只读提示。
- **目录树自动同步**：新建文件夹、粘贴文件夹、删除文件夹后，树里对应节点即时增补或移除并重新排序，不需要手动刷新。
- **状态栏**：左侧当前目录统计（目录数 / 文件数 / 总大小，含隐藏与筛选信息），中间已选与剪贴板，右侧插件版本号。

## 安装

### 方式一：deb 包（推荐）

```bash
sudo apt install ./cockpit-file-manager_1.5.9_all.deb
```

安装到 `/usr/share/cockpit/file-manager/`，不需要重启服务。卸载：`sudo apt remove cockpit-file-manager`。

### 方式二：直接拷贝

```bash
sudo mkdir -p /usr/share/cockpit/file-manager
sudo cp manifest.json index.html app.js app.css /usr/share/cockpit/file-manager/
sudo chown -R root:root /usr/share/cockpit/file-manager
sudo chmod -R 755 /usr/share/cockpit/file-manager
```

或在该目录执行 `sudo sh install.sh`。装好后刷新 Cockpit，左侧「系统」分组里会出现「文件管理」。

## 权限模型

插件默认以 `superuser: "try"` 运行命令：

- 登录账号在 `sudo` 组、且已通过 Cockpit 提权：`/etc`、`/root`、`/var/lib` 等目录可读可写，页面左下角显示绿色「管理员权限可用（sudo）」。
- 普通账号：只能操作自身有权限的路径，系统目录会提示权限不足（左下角橙色提示）。

插件本身不保存任何密码，也不绕过 Cockpit 的提权机制。

![布局与留白](preview/layout.png)

## 打包

仓库根目录的 `build-deb.js` 是打包脚本（纯 Node 实现 ar + ustar + gzip，不依赖 `dpkg-deb`）：

```bash
node build-deb.js     # 生成 cockpit-file-manager_<版本>_all.deb，并自检 ar/tar 结构
```

版本号需要同步两处：`cockpit-file-manager/app.js` 的 `APP_VERSION` 与 `build-deb.js` 的 `VERSION`，脚本会在打包时校验两者一致。

远程部署脚本 `deploy.example.py` 用 paramiko，凭据通过环境变量传入：

```bash
export FM_HOST=192.168.0.10 FM_USER=root FM_PASS=your-password
python deploy.example.py install    # 或 inspect / clean
```

## 实现要点

- **列目录**：一次 `sh -c` 完成可读性探测与 `find -printf` 列表输出，目录不可读时用标记位返回，避免额外往返；`%m` 取八进制权限（`%a` 是访问时间，容易踩坑）。
- **文本 / 二进制判定**：先按扩展名秒判，只有两边都不认识的扩展名才在首屏渲染后的浏览器空闲时段批量补问 `file --mime-type`，不阻塞列表。
- **渲染**：首屏同步渲染 300 行，余下分帧补齐；排序复用同一个 `Intl.Collator`；`visibleEntries` 对排序 + 筛选结果做缓存。
- **并发**：目录树与列表并行请求；`load()` 带序号，连点目录时旧响应不覆盖新目录；树节点展开复用同一个 pending 请求，避免同一层子目录被追加两次。
- **下载 / 上传**：分块 `dd` 读字节（4 MB 一块）并通过 `cockpit.spawn` 的二进制流传递；上传写入时先落到临时文件再原子替换。

## 已知限制

- 文本编辑上限 4 MB，单文件上传上限 200 MB，单次下载上限 512 MB；更大的文件请用 `scp` / `rsync`。
- 文件名含制表符 / 换行时列表解析会异常（正常文件不受影响）。
- 目录树惰性加载，不监听文件系统变化；外部改动需要点刷新。
- 删除与递归 chmod/chown 只做一次确认，`/` 根目录禁止删除。请谨慎在生产机上使用管理员权限。

## 截图

| 权限与属主对话框 |
| --- |
| ![权限对话框](preview/permission-dialog.png) |

## 开发说明

```
cockpit-file-manager/     插件本体（装到 /usr/share/cockpit/file-manager/）
  manifest.json           清单：菜单标签「文件管理」，order 101
  index.html              页面骨架
  app.css                 样式（含浅色 / 深色适配）
  app.js                  全部逻辑
  install.sh              一键安装脚本
build-deb.js              纯 Node 打包脚本
deploy.example.py         远程部署示例（凭据走环境变量）
preview/                  界面截图
```

## 许可证

MIT，见 [LICENSE](LICENSE)。