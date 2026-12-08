#!/usr/bin/env python3
"""Build a portable Linux amd64 release for the glibc 2.28 baseline."""

import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile
import zlib

from package_common import (
    ROOT, NODE_MODULE_ABI, NODE_VERSION, build_recorder, build_server,
    download, download_electron, install_server_dependencies, read_json, run, sha256,
)


DEFAULT_CACHE = ROOT / 'dist/.linux-amd64-cache'
GLIBC_VERSION = '2.28'
SQLITE_BUILD_REVISION = 1
SQLITE_BINARY = 'better_sqlite3.node'
SQLITE_BUILD_IMAGE = (
    'quay.io/pypa/manylinux_2_28_x86_64'
    '@sha256:7b5703aadd717d6713068e4b088f2112377b303ca887904d560361a1d1e753ad'
)
# nodejs.org v24.23.0 SHASUMS256.txt. Keep these pins with NODE_VERSION.
NODE_RUNTIME_SHA256 = '2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369'
NODE_HEADERS_SHA256 = '9e81fcb5095901cc019d786c8e7042f7e341937b378cb00f6aaa2d5dc5695d8c'

START_SERVER = '''#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
export WEBXPORT_DATA_DIR="${WEBXPORT_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/webxport/server}"
export WEBXPORT_WEB_DIST="${WEBXPORT_WEB_DIST:-$root/server/web}"
exec "$root/server/node" "$root/server/src/index.js" "$@"
'''

START_RECORDER = '''#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ "${1:-}" = --check ]; then
  exec ldd "$root/desktop/webxport"
fi
exec "$root/desktop/webxport" --disable-background-networking "$@"
'''

LINUX_README = '''WebXport · Linux amd64 离线版

目标环境为 UOS Desktop 20 Professional，x86_64，glibc 2.28，内核 4.19。
包内包含桌面录制器、控制台、Node.js 和 SQLite 扩展。目标机解压后即可使用。

1. 解压整个 tar.gz，在解压目录执行 ./start.sh（或 ./start-recorder.sh），会自动启动本地服务并打开控制台，无需启动两个脚本或手动填写服务器地址。
2. 首次启动会自动创建管理员账号，登录页会显示账号与初始密码并支持一键填入；登录后可在「账号设置」中修改密码。
3. 登录后可在控制台左下角配对录制器。关闭窗口后会自动停止内置本地服务。
4. 默认数据与服务日志目录为 ~/.local/share/webxport/server。

可选用法：
- 仅启动独立服务端（如供局域网使用）：执行 ./start-server.sh。
- 连接已有或局域网服务：在登录页点击「切换服务器地址」，或通过菜单「服务器设置…」修改。

录制器依赖 UOS 桌面的 GTK、NSS、X11/Wayland、GBM 和 ALSA 等运行库。
运行 ./start.sh --check 可检查缺失的直接依赖，必要时请用同版本 UOS 离线介质补齐。
如果系统的 Chromium 沙箱策略阻止启动，请让管理员配置用户命名空间或在 root 拥有的安装目录
中为 desktop/chrome-sandbox 设置 owner=root:root 和权限 4755。
需要 AI 分析时，可在设置中配置本机或内网模型服务。
'''


def fetch_node(cache, suffix, expected):
    name = f'node-v{NODE_VERSION}-{suffix}'
    url = f'https://nodejs.org/dist/v{NODE_VERSION}/{name}'
    return download(url, cache, name, expected)


def sqlite_cache_path(cache, version):
    key = f'{version}-node-v{NODE_MODULE_ABI}-linux-amd64-glibc-{GLIBC_VERSION}-r{SQLITE_BUILD_REVISION}'
    return cache / 'sqlite' / f'better-sqlite3-{key}.zip'


def read_sqlite_cache(path):
    try:
        with zipfile.ZipFile(path) as archive:
            binary = archive.read(SQLITE_BINARY)
            expected = archive.read('SHA256').strip()
        if hashlib.sha256(binary).hexdigest().encode('ascii') == expected:
            return binary
    except FileNotFoundError:
        return None
    except (zipfile.BadZipFile, zlib.error, KeyError):
        pass
    print(f'SQLite 缓存校验失败：{path.name}', flush=True)
    return None


def save_sqlite_cache(path, binary):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=path.parent, prefix='.sqlite-') as directory:
        temporary = Path(directory) / path.name
        with zipfile.ZipFile(temporary, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr(SQLITE_BINARY, binary)
            archive.writestr('SHA256', hashlib.sha256(binary).hexdigest() + '\n')
        temporary.replace(path)


def compile_sqlite(work, cache, package, node_runtime):
    if shutil.which('docker') is None:
        raise RuntimeError('SQLite 缓存未命中。首次构建需要 Docker，或可复制已有的 SQLite 缓存。')
    node_headers = fetch_node(cache, 'headers.tar.gz', NODE_HEADERS_SHA256)
    source = work / 'sqlite-source'
    shutil.copytree(package, source)
    run(
        'docker', 'run', '--rm', '--platform', 'linux/amd64', '--network', 'none',
        '--user', f'{os.getuid()}:{os.getgid()}', '-e', 'HOME=/tmp',
        '-v', f'{work}:/work', '-v', f'{cache}:/cache:ro',
        SQLITE_BUILD_IMAGE, 'sh', '-euc', '''
            test "$(getconf GNU_LIBC_VERSION)" = "glibc $4"
            tar -xf "/cache/$1" -C /tmp
            tar -xf "/cache/$2" -C /tmp
            runtime="/tmp/node-v$3-linux-x64"
            export PATH="$runtime/bin:$PATH"
            export LDFLAGS="-static-libstdc++ -static-libgcc"
            cd /work/sqlite-source
            node "$runtime/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js" rebuild \
                --nodedir="/tmp/node-v$3" --python=/opt/python/cp311-cp311/bin/python3 --jobs=4
            test "$(node -p 'process.versions.modules')" = "$5"
            node -e "require('./build/Release/better_sqlite3.node')"
        ''', 'sh', node_runtime.name, node_headers.name, NODE_VERSION, GLIBC_VERSION, NODE_MODULE_ABI,
    )
    return (source / 'build/Release' / SQLITE_BINARY).read_bytes()


def get_sqlite(work, cache, package, node_runtime):
    version = read_json(package / 'package.json')['version']
    path = sqlite_cache_path(cache, version)
    binary = read_sqlite_cache(path)
    if binary is not None:
        print(f'复用 SQLite 缓存：{path.name}', flush=True)
        return binary
    print(f'编译 SQLite {version}（glibc {GLIBC_VERSION}）…', flush=True)
    binary = compile_sqlite(work, cache, package, node_runtime)
    save_sqlite_cache(path, binary)
    return binary


def build_release(work, release, cache, version):
    modules = install_server_dependencies(work, offline=True)
    node_runtime = fetch_node(cache, 'linux-x64.tar.xz', NODE_RUNTIME_SHA256)
    sqlite = get_sqlite(work, cache, modules / 'better-sqlite3', node_runtime)

    desktop = release / 'desktop'
    with zipfile.ZipFile(download_electron(cache, 'linux-x64')) as archive:
        archive.extractall(desktop)
    (desktop / 'electron').rename(desktop / 'webxport')
    for name in ('webxport', 'chrome-sandbox', 'chrome_crashpad_handler'):
        (desktop / name).chmod(0o755)
    build_recorder(desktop, version)

    server = release / 'server'
    sqlite_binary = build_server(server, modules, version)
    sqlite_binary.parent.mkdir(parents=True, exist_ok=True)
    sqlite_binary.write_bytes(sqlite)
    with tarfile.open(node_runtime, 'r:xz') as archive:
        prefix = f'node-v{NODE_VERSION}-linux-x64'
        for source, target in (('bin/node', 'node'), ('LICENSE', 'LICENSE.node.txt')):
            with archive.extractfile(f'{prefix}/{source}') as origin, (server / target).open('wb') as file:
                shutil.copyfileobj(origin, file)
    (server / 'node').chmod(0o755)

    for name, content in (
        ('start.sh', START_RECORDER),
        ('start-server.sh', START_SERVER),
        ('start-recorder.sh', START_RECORDER),
    ):
        path = release / name
        path.write_text(content, encoding='utf-8', newline='\n')
        path.chmod(0o755)
    (release / '使用说明.txt').write_text(LINUX_README, encoding='utf-8')


def archive_metadata(entry):
    if entry.issym() or entry.islnk():
        raise RuntimeError(f'发布包中存在意外的链接：{entry.name}')
    entry.uid = entry.gid = 0
    entry.uname = entry.gname = 'root'
    return entry


def write_release(release, output):
    with tempfile.TemporaryDirectory(dir=output.parent, prefix='.linux-amd64-') as directory:
        temporary = Path(directory) / output.name
        with tarfile.open(temporary, 'w:gz', compresslevel=4) as archive:
            archive.add(release, arcname=release.name, filter=archive_metadata)
        checksum = temporary.with_name(temporary.name + '.sha256')
        checksum.write_text(f'{sha256(temporary)}  {output.name}\n', encoding='utf-8')
        temporary.replace(output)
        checksum.replace(output.with_name(output.name + '.sha256'))


def main():
    version = read_json(ROOT / 'package.json')['version']
    name = f'WebXport-{version}-linux-amd64-uos20-offline'
    parser = argparse.ArgumentParser(description='生成 WebXport Linux amd64 离线包（glibc 2.28）')
    parser.add_argument('--output', type=Path, default=ROOT / 'dist' / f'{name}.tar.gz', help='压缩包输出路径')
    parser.add_argument('--cache-dir', type=Path, default=DEFAULT_CACHE, help='运行时与 SQLite 缓存目录')
    args = parser.parse_args()
    output = args.output.resolve()
    cache = args.cache_dir.resolve()
    for required in ('node', 'pnpm', 'curl'):
        if shutil.which(required) is None:
            parser.error(f'PATH 中缺少 {required}')
    output.parent.mkdir(parents=True, exist_ok=True)
    cache.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='webxport-linux-amd64-') as directory:
        work = Path(directory)
        release = work / name
        build_release(work, release, cache, version)
        print('压缩 Linux amd64 离线包…', flush=True)
        write_release(release, output)
    print(f'已生成 {output}')


if __name__ == '__main__':
    try:
        main()
    except (OSError, RuntimeError, subprocess.CalledProcessError, zipfile.BadZipFile, tarfile.TarError) as error:
        sys.exit(f'打包失败：{error}')
