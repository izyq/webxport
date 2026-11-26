#!/usr/bin/env python3
"""Build the portable Windows x64 release from the current workspace."""

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile


ROOT = Path(__file__).resolve().parents[1]
RECORDER = ROOT / 'apps/recorder'
SERVER = ROOT / 'apps/server'
CORE = ROOT / 'packages/core'
RUNTIME_CACHE = ROOT / 'dist/.win-x64-cache'
NODE_VERSION = '24.20.0'
NODE_MODULE_ABI = '137'  # Node.js 24 native module ABI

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

1. 解压整个压缩包，双击 Start-Local-Server.cmd，保持服务窗口开启。
2. 双击 WebXport.exe，首次连接时填写 http://127.0.0.1:8787。
3. 管理员邮箱和初始密码显示在首次启动的服务窗口中。登录后可在控制台左下角配对录制器。
4. 在服务窗口按 Ctrl+C 可停止服务。数据默认保存在 %LOCALAPPDATA%\WebXport\Server。

如果已有 WebXport 服务，直接打开 WebXport.exe 并填写现有服务地址即可。
'''


def run(*args, cwd=ROOT, capture=False):
    command = [str(arg) for arg in args]
    result = subprocess.run(
        command, cwd=cwd, check=True, text=True, stdout=subprocess.PIPE if capture else None,
    )
    return result.stdout


def read_json(file):
    return json.loads(file.read_text(encoding='utf-8'))


def write_package(directory, **fields):
    (directory / 'package.json').write_text(json.dumps(fields, indent=2) + '\n', encoding='utf-8')


def installed_manifest(name, cwd):
    location = run('node', '-p', f"require.resolve('{name}/package.json')", cwd=cwd, capture=True)
    return Path(location.strip())


def fetch(url, output=None):
    args = ['curl', '--fail', '--location', '--silent', '--show-error', '--retry', '2', '--connect-timeout', '20']
    if output is not None:
        args.extend(('--output', output))
    return run(*args, url, capture=output is None)


def sha256(file):
    digest = hashlib.sha256()
    with file.open('rb') as source:
        for block in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def download(url, cache, name, expected):
    output = cache / name
    if output.is_file() and sha256(output) == expected:
        return output
    with tempfile.TemporaryDirectory(dir=cache, prefix='.download-') as directory:
        temporary = Path(directory) / name
        fetch(url, temporary)
        if sha256(temporary) != expected:
            raise RuntimeError(f'SHA-256 校验失败：{name}')
        temporary.replace(output)
    return output


def download_runtimes(sqlite_version):
    RUNTIME_CACHE.mkdir(parents=True, exist_ok=True)
    electron_manifest = installed_manifest('electron', RECORDER)
    electron_version = read_json(electron_manifest)['version']
    electron_name = f'electron-v{electron_version}-win32-x64.zip'
    electron_checksums = read_json(electron_manifest.with_name('checksums.json'))
    electron_zip = download(
        f'https://github.com/electron/electron/releases/download/v{electron_version}/{electron_name}',
        RUNTIME_CACHE, electron_name, electron_checksums[electron_name],
    )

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


def install_server_dependencies(work):
    workspace = work / 'workspace'
    workspace.mkdir()
    for name in ('package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml'):
        shutil.copyfile(ROOT / name, workspace / name)
    for package in (SERVER, CORE):
        destination = workspace / package.relative_to(ROOT)
        destination.mkdir(parents=True)
        shutil.copyfile(package / 'package.json', destination / 'package.json')
    run(
        'pnpm', 'install', '--frozen-lockfile', '--prod', '--ignore-scripts', '--config.node-linker=hoisted',
        cwd=workspace,
    )
    return workspace / 'node_modules'


def compile_sources(package, destination):
    source = (package / 'src').as_posix()
    run(
        'pnpm', 'exec', 'esbuild', f'{source}/**/*.ts', f'--outbase={source}', f'--outdir={destination.as_posix()}',
        '--platform=node', '--format=esm', f'--target=node{NODE_VERSION}', '--log-level=warning', cwd=RECORDER,
    )
    for asset in (package / 'src').rglob('*'):
        if asset.is_file() and asset.suffix != '.ts':
            target = destination / asset.relative_to(package / 'src')
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(asset, target)


def copy_archive_member(archive, member, destination):
    with archive.open(member) as source, destination.open('wb') as target:
        shutil.copyfileobj(source, target)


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
    app = release / 'resources/app'
    (app.parent / 'default_app.asar').unlink(missing_ok=True)
    app.mkdir()
    write_package(
        app, name='webxport-recorder', productName='WebXport', version=version, main='dist/main.cjs', private=True,
    )
    run('node', RECORDER / 'build.mjs', app / 'dist')

    server = release / 'server'
    target_modules = server / 'node_modules'
    server.mkdir()
    write_package(server, name='@webxport/server', version=version, type='module', private=True)
    with zipfile.ZipFile(node_zip) as runtime:
        prefix = f'node-v{NODE_VERSION}-win-x64'
        copy_archive_member(runtime, f'{prefix}/node.exe', server / 'node.exe')
        copy_archive_member(runtime, f'{prefix}/LICENSE', server / 'LICENSE.node.txt')

    # 服务端发布为 JavaScript。tsx 及其宿主平台依赖只用于开发。
    dev_tools = ('.bin', 'tsx', 'esbuild', '@esbuild', 'fsevents')
    shutil.copytree(modules, target_modules, symlinks=True, ignore=shutil.ignore_patterns(*dev_tools))
    sqlite_binary = target_modules / 'better-sqlite3/build/Release/better_sqlite3.node'
    sqlite_binary.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(sqlite_tar, 'r:gz') as archive:
        with archive.extractfile('build/Release/better_sqlite3.node') as source, sqlite_binary.open('wb') as target:
            shutil.copyfileobj(source, target)

    core = target_modules / '@webxport/core'
    core.mkdir(parents=True)
    core_manifest = read_json(CORE / 'package.json')
    core_exports = {key: value.removesuffix('.ts') + '.js' for key, value in core_manifest['exports'].items()}
    write_package(
        core, name=core_manifest['name'], version=core_manifest['version'], type='module',
        exports=core_exports, private=True,
    )
    compile_sources(CORE, core / 'src')
    compile_sources(SERVER, server / 'src')
    run('pnpm', '--filter', '@webxport/web', 'run', 'build', '--outDir', server / 'web', '--emptyOutDir')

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
