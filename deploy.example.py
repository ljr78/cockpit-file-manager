# -*- coding: utf-8 -*-
"""把 cockpit-file-manager 部署到远程 Debian 服务器（示例脚本）

凭据全部通过环境变量传入，不要把密码写进仓库：

    export FM_HOST=192.168.0.10
    export FM_USER=root
    export FM_PASS=your-password

用法：
    python deploy.example.py inspect    # 看系统 / Cockpit / 插件目录现状
    python deploy.example.py install    # 上传 deb 并 dpkg 安装
    python deploy.example.py clean      # 清理远端临时 deb
"""
import os
import sys

import paramiko

HOST = os.environ.get("FM_HOST", "")
USER = os.environ.get("FM_USER", "root")
PWD = os.environ.get("FM_PASS", "")
PORT = int(os.environ.get("FM_PORT", "22"))
VERSION = os.environ.get("FM_VERSION", "1.5.1")

ROOT = os.path.dirname(os.path.abspath(__file__))
DEB_NAME = "cockpit-file-manager_%s_all.deb" % VERSION
DEB = os.path.join(ROOT, DEB_NAME)
REMOTE_DEB = "/tmp/" + DEB_NAME


def connect():
    if not HOST or not PWD:
        sys.exit("请先设置 FM_HOST / FM_USER / FM_PASS 环境变量")
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(HOST, port=PORT, username=USER, password=PWD,
              timeout=15, banner_timeout=20, auth_timeout=20,
              allow_agent=False, look_for_keys=False)
    return c


def run(c, cmd, timeout=120):
    stdin, stdout, stderr = c.exec_command(cmd, timeout=timeout)
    out = stdout.read().decode("utf-8", "replace")
    err = stderr.read().decode("utf-8", "replace")
    code = stdout.channel.recv_exit_status()
    return code, out, err


def section(title):
    print("\n=== %s ===" % title)


def inspect(c):
    cmds = [
        ("系统版本", "cat /etc/os-release | head -4; uname -r"),
        ("Cockpit 版本", "cockpit-bridge --version 2>/dev/null || echo 'cockpit-bridge 不存在'"),
        ("Cockpit 包", "dpkg -l cockpit 2>/dev/null | tail -n +6 || echo '未安装 cockpit'"),
        ("插件目录", "ls -ld /usr/share/cockpit 2>/dev/null || echo '/usr/share/cockpit 不存在'"),
        ("已有插件", "ls /usr/share/cockpit 2>/dev/null | head -20"),
        ("磁盘空间", "df -h /usr /tmp | tail -n +2"),
        ("CPU/内存", "nproc; free -m | head -2"),
    ]
    for name, cmd in cmds:
        code, out, err = run(c, cmd)
        section(name)
        print(out.strip() or "(空)")
        if err.strip():
            print("[stderr] " + err.strip())


def install(c):
    size = os.path.getsize(DEB)
    section("上传安装包")
    print("%s -> %s (%d 字节)" % (DEB, REMOTE_DEB, size))
    sftp = c.open_sftp()
    sftp.put(DEB, REMOTE_DEB)
    print("上传完成, 远程大小: %d" % sftp.stat(REMOTE_DEB).st_size)
    sftp.close()

    section("校验上传文件")
    code, out, err = run(c, "md5sum %s" % REMOTE_DEB)
    print(out.strip() or err.strip())

    section("dpkg 安装")
    code, out, err = run(c, "dpkg -i %s 2>&1" % REMOTE_DEB, timeout=300)
    print(out.strip() or err.strip())
    print("退出码: %d" % code)

    if code != 0:
        section("依赖修复尝试")
        code2, out2, err2 = run(c, "apt-get -f install -y 2>&1 | tail -20", timeout=600)
        print(out2.strip() or err2.strip())
        print("退出码: %d" % code2)

    section("安装结果")
    for name, cmd in [
        ("包状态", "dpkg -s cockpit-file-manager 2>/dev/null | head -8"),
        ("文件清单", "dpkg -L cockpit-file-manager"),
        ("目录权限", "ls -l /usr/share/cockpit/file-manager"),
        ("Cockpit 服务", "systemctl is-active cockpit.socket 2>/dev/null; ss -lntp 2>/dev/null | grep 9090"),
    ]:
        code, out, err = run(c, cmd)
        section(name)
        print(out.strip() or "(空)")
        if err.strip():
            print("[stderr] " + err.strip())


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "inspect"
    cli = connect()
    try:
        if mode == "inspect":
            inspect(cli)
        elif mode == "install":
            install(cli)
        elif mode == "clean":
            run(cli, "rm -f %s" % REMOTE_DEB)
            print("已清理 " + REMOTE_DEB)
        else:
            print("unknown mode")
    finally:
        cli.close()