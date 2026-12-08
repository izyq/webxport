"""Shared build steps for the portable WebXport packages."""

import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]
RECORDER = ROOT / 'apps/recorder'
SERVER = ROOT / 'apps/server'
CORE = ROOT / 'packages/core'
# Node 24.22 changed cleanup-hook removal to work without a current V8 context.
NODE_VERSION = '24.23.0'
NODE_MODULE_ABI = '137'  # Node.js 24 native module ABI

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


def install_server_dependencies(work, *, offline=False):
    workspace = work / 'workspace'
    workspace.mkdir()
    for name in ('package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml'):
        shutil.copyfile(ROOT / name, workspace / name)
    for package in (SERVER, CORE):
        destination = workspace / package.relative_to(ROOT)
        destination.mkdir(parents=True)
        shutil.copyfile(package / 'package.json', destination / 'package.json')
    args = ['pnpm', 'install', '--frozen-lockfile', '--prod', '--ignore-scripts', '--config.node-linker=hoisted']
    if offline:
        args.append('--offline')
    run(*args, cwd=workspace)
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


def download_electron(cache, platform):
    manifest = installed_manifest('electron', RECORDER)
    version = read_json(manifest)['version']
    name = f'electron-v{version}-{platform}.zip'
    checksums = read_json(manifest.with_name('checksums.json'))
    url = f'https://github.com/electron/electron/releases/download/v{version}/{name}'
    return download(url, cache, name, checksums[name])


def build_recorder(desktop, version):
    resources = desktop / 'resources'
    (resources / 'default_app.asar').unlink(missing_ok=True)
    app = resources / 'app'
    app.mkdir()
    write_package(
        app, name='webxport-recorder', productName='WebXport', version=version, main='dist/main.cjs', private=True,
    )
    run('node', RECORDER / 'build.mjs', app / 'dist')


def build_server(server, modules, version):
    target_modules = server / 'node_modules'
    server.mkdir()
    write_package(server, name='@webxport/server', version=version, type='module', private=True)

    # tsx 及其宿主平台依赖只用于开发，发布包直接运行 JavaScript。
    dev_tools = ('.bin', 'tsx', 'esbuild', '@esbuild', 'fsevents')
    shutil.copytree(modules, target_modules, symlinks=True, ignore=shutil.ignore_patterns(*dev_tools))

    core = target_modules / '@webxport/core'
    core.mkdir(parents=True)
    manifest = read_json(CORE / 'package.json')
    exports = {key: value.removesuffix('.ts') + '.js' for key, value in manifest['exports'].items()}
    write_package(core, name=manifest['name'], version=manifest['version'], type='module', exports=exports, private=True)
    compile_sources(CORE, core / 'src')
    compile_sources(SERVER, server / 'src')
    run('pnpm', '--filter', '@webxport/web', 'run', 'build', '--outDir', server / 'web', '--emptyOutDir')
    return target_modules / 'better-sqlite3/build/Release/better_sqlite3.node'
