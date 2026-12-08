#!/usr/bin/env python3
"""Build the portable Windows x64 release from the current workspace."""

import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile


from package_common import (
    ROOT, NODE_MODULE_ABI, NODE_VERSION, build_recorder, build_server, copy_archive_member,
    download, download_electron, fetch, install_server_dependencies, read_json,
)


RUNTIME_CACHE = ROOT / 'dist/.win-x64-cache'

START_SERVER = r'''@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0" || exit /b 1
if not defined WEBXPORT_DATA_DIR set "WEBXPORT_DATA_DIR=%LOCALAPPDATA%\WebXport\Server"
if not defined WEBXPORT_WEB_DIST set "WEBXPORT_WEB_DIST=%~dp0server\web"
"%~dp0server\node.exe" "%~dp0server\src\index.js"
set "status=%errorlevel%"
if not "%status%"=="0" pause
exit /b %status%
'''

WINDOWS_README = r'''WebXport · Windows x64 免安装版

1. 解压整个压缩包，直接双击 WebXport.exe 即可自动启动本地服务并打开控制台，无需再手动启动第二个脚本或填写服务器地址。
2. 首次启动会自动创建管理员账号，登录页会显示账号与初始密码并支持一键填入；登录后可在「账号设置」中修改密码。
3. 登录后可在控制台左下角配对录制器。关闭 WebXport.exe 时会自动停止内置本地服务。
4. 数据与服务日志默认保存在 %LOCALAPPDATA%\WebXport\Server。

可选用法：
- 仅启动独立服务端（如供局域网使用）：双击 Start-Local-Server.cmd。
- 连接已有或局域网服务：在登录页点击「切换服务器地址」，或通过菜单「服务器设置…」修改。
'''


def download_runtimes(sqlite_version):
    RUNTIME_CACHE.mkdir(parents=True, exist_ok=True)
    electron_zip = download_electron(RUNTIME_CACHE, 'win32-x64')

    node_base = f'https://nodejs.org/dist/v{NODE_VERSION}'
    node_name = f'node-v{NODE_VERSION}-win-x64.zip'
    node_checksums = fetch(f'{node_base}/SHASUMS256.txt').splitlines()
    node_checksum = next((line.split()[0] for line in node_checksums if line.endswith(f'  {node_name}')), None)
    if node_checksum is None:
        raise RuntimeError(f'Node.js 发布页缺少校验值：{node_name}')
    node_zip = download(f'{node_base}/{node_name}', RUNTIME_CACHE, node_name, node_checksum)

    sqlite_name = f'better-sqlite3-v{sqlite_version}-node-v{NODE_MODULE_ABI}-win32-x64.tar.gz'
    release = json.loads(fetch(f'https://api.github.com/repos/WiseLibs/better-sqlite3/releases/tags/v{sqlite_version}'))
    asset = next((item for item in release['assets'] if item['name'] == sqlite_name), {})
    digest = asset.get('digest') or ''
    if not digest.startswith('sha256:'):
        raise RuntimeError(f'发布页缺少 Windows x64 SQLite 预编译包或校验值：{sqlite_name}')
    sqlite_tar = download(asset['browser_download_url'], RUNTIME_CACHE, sqlite_name, digest.removeprefix('sha256:'))
    return electron_zip, node_zip, sqlite_tar


def build_release(work, release, version):
    print('安装服务端锁定依赖…', flush=True)
    modules = install_server_dependencies(work)
    sqlite_version = read_json(modules / 'better-sqlite3/package.json')['version']
    print('获取并验证 Windows x64 运行时…', flush=True)
    electron_zip, node_zip, sqlite_tar = download_runtimes(sqlite_version)

    with zipfile.ZipFile(electron_zip) as runtime:
        runtime.extractall(release)
    (release / 'electron.exe').rename(release / 'WebXport.exe')
    wer = release / 'electron_wer.dll'
    if wer.exists():
        wer.rename(release / 'WebXport_wer.dll')
    build_recorder(release, version)

    server = release / 'server'
    sqlite_binary = build_server(server, modules, version)
    with zipfile.ZipFile(node_zip) as runtime:
        prefix = f'node-v{NODE_VERSION}-win-x64'
        copy_archive_member(runtime, f'{prefix}/node.exe', server / 'node.exe')
        copy_archive_member(runtime, f'{prefix}/LICENSE', server / 'LICENSE.node.txt')

    sqlite_binary.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(sqlite_tar, 'r:gz') as archive:
        with archive.extractfile('build/Release/better_sqlite3.node') as source, sqlite_binary.open('wb') as target:
            shutil.copyfileobj(source, target)

    (release / 'Start-Local-Server.cmd').write_bytes(START_SERVER.replace('\n', '\r\n').encode('ascii'))
    (release / '使用说明.txt').write_bytes(WINDOWS_README.replace('\n', '\r\n').encode('utf-8-sig'))


def write_zip(release, output):
    with tempfile.NamedTemporaryFile(dir=output.parent, prefix=f'.{output.name}.', suffix='.tmp', delete=False) as file:
        temporary = Path(file.name)
    try:
        with zipfile.ZipFile(temporary, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=5) as archive:
            for file in sorted(release.rglob('*')):
                if file.is_symlink():
                    raise RuntimeError(f'Windows ZIP 无法保留依赖符号链接：{file.relative_to(release)}')
                if file.is_file():
                    archive.write(file, file.relative_to(release.parent))
        with zipfile.ZipFile(temporary) as archive:
            bad_file = archive.testzip()
            if bad_file is not None:
                raise RuntimeError(f'ZIP 校验失败：{bad_file}')
        temporary.replace(output)
    finally:
        temporary.unlink(missing_ok=True)


def main():
    version = read_json(ROOT / 'package.json')['version']
    name = f'WebXport-{version}-win-x64'
    parser = argparse.ArgumentParser(description='生成 WebXport Windows x64 免安装包')
    parser.add_argument('--output', type=Path, default=ROOT / 'dist' / f'{name}.zip', help='ZIP 输出路径')
    output = parser.parse_args().output.resolve()
    for required in ('node', 'pnpm', 'curl'):
        if shutil.which(required) is None:
            parser.error(f'PATH 中缺少 {required}')
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='webxport-win-x64-') as directory:
        work = Path(directory)
        release = work / name
        build_release(work, release, version)
        print('压缩并验证 ZIP…', flush=True)
        write_zip(release, output)
    print(f'已生成 {output}')


if __name__ == '__main__':
    try:
        main()
    except (OSError, RuntimeError, subprocess.CalledProcessError, zipfile.BadZipFile, tarfile.TarError) as error:
        sys.exit(f'打包失败：{error}')
