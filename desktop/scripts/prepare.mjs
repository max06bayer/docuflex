import { distributionProfile } from './distribution.mjs';
import { prepareStoreNativeBackend, prepareStoreTexBundle } from './prepare-app-store.mjs';
import { prepareOllamaRuntime } from './prepare-ollama.mjs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { findForbidden, scrubStoreText } from './app-store-scrub.mjs';
import { access, cp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = resolve(desktopRoot, '..');
const tauriRoot = join(desktopRoot, 'src-tauri');
const distRoot = join(desktopRoot, 'dist');
const profile = distributionProfile();
const resourcesRoot = profile.resources;
const cacheRoot = join(desktopRoot, '.cache');
const nodeVersion = 'v24.18.0';
const supportedTargets = new Set(['darwin-arm64', 'win32-x64', 'linux-x64']);
const target = `${process.platform}-${process.arch}`;
const nodePlatform = process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win' : 'linux';
const nodeExtension = process.platform === 'win32' ? 'zip' : 'tar.xz';
const nodeArchiveName = `node-${nodeVersion}-${nodePlatform}-${process.arch}.${nodeExtension}`;
const nodeDownloadBase = `https://nodejs.org/dist/${nodeVersion}`;

function run(binary, args, options = {}) {
  execFileSync(binary, args, {
    cwd: options.cwd ?? repositoryRoot,
    env: { ...process.env, ...options.env },
    stdio: options.stdio ?? 'inherit'
  });
}

function runNpm(args, options = {}) {
  const npmCli = process.env.npm_execpath;
  if (!npmCli) throw new Error('Run desktop staging through npm so npm_execpath is available.');
  run(process.execPath, [npmCli, ...args], options);
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function download(url, destination) {
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error(`Could not download ${url}: HTTP ${response.status}`);
  await writeFile(destination, new Uint8Array(await response.arrayBuffer()));
}

async function verifyNodeArchive(archivePath) {
  const checksumPath = join(cacheRoot, `SHASUMS256-${nodeVersion}.txt`);
  if (!(await exists(checksumPath))) await download(`${nodeDownloadBase}/SHASUMS256.txt`, checksumPath);
  const checksums = await readFile(checksumPath, 'utf8');
  const checksumLine = checksums.split('\n').find((line) => line.endsWith(`  ${nodeArchiveName}`));
  if (!checksumLine) throw new Error(`Node checksum is missing for ${nodeArchiveName}.`);
  const expected = checksumLine.split(/\s+/)[0];
  const actual = createHash('sha256').update(await readFile(archivePath)).digest('hex');
  if (actual !== expected) throw new Error(`Node checksum failed for ${nodeArchiveName}.`);
}

async function prepareNodeRuntime() {
  const archivePath = join(cacheRoot, nodeArchiveName);
  if (!(await exists(archivePath))) await download(`${nodeDownloadBase}/${nodeArchiveName}`, archivePath);
  await verifyNodeArchive(archivePath);
  const extractionRoot = join(tmpdir(), `docuflex-node-${process.pid}`);
  await rm(extractionRoot, { recursive: true, force: true });
  await mkdir(extractionRoot, { recursive: true });
  try {
    run('tar', ['-xf', archivePath, '-C', extractionRoot]);
    const extractedNode = join(extractionRoot, `node-${nodeVersion}-${nodePlatform}-${process.arch}`);
    const bundledNode = join(resourcesRoot, 'runtime', 'node');
    await mkdir(join(bundledNode, 'bin'), { recursive: true });
    const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
    await cp(join(extractedNode, nodeName === 'node.exe' ? nodeName : 'bin/node'), join(bundledNode, 'bin', nodeName));
    await cp(join(extractedNode, 'LICENSE'), join(bundledNode, 'LICENSE'));
  } finally {
    await rm(extractionRoot, { recursive: true, force: true });
  }
}

function javaHome() {
  if (process.env.JAVA_HOME?.trim()) return process.env.JAVA_HOME.trim();
  if (process.platform === 'darwin') {
    return execFileSync('/usr/libexec/java_home', ['-v', '17'], { encoding: 'utf8' }).trim();
  }
  throw new Error('JAVA_HOME must point to a JDK 17 runtime on Windows and Linux.');
}

async function prepareJavaRuntime() {
  const jdk = javaHome();
  const javaRuntime = join(resourcesRoot, 'runtime', 'java');
  const jlink = join(jdk, 'bin', process.platform === 'win32' ? 'jlink.exe' : 'jlink');
  run(jlink, [
    '--add-modules',
    'java.base,java.desktop,java.naming,java.prefs,java.sql,jdk.httpserver',
    '--strip-debug',
    '--no-header-files',
    '--no-man-pages',
    '--compress=2',
    '--output',
    javaRuntime
  ]);
  if (process.platform === 'darwin') {
    const legalDirectory = join(javaRuntime, 'legal');
    const expandedLegalDirectory = join(javaRuntime, 'legal-expanded');
    run('cp', ['-RL', legalDirectory, expandedLegalDirectory]);
    await rm(legalDirectory, { recursive: true, force: true });
    await rename(expandedLegalDirectory, legalDirectory);
    run('chmod', ['-R', 'u+rw', legalDirectory]);
  }
}

// macOS builds bring their own Python: a pinned, relocatable CPython from
// python-build-standalone, verified by checksum, with the conversion packages
// installed into it. Nothing is borrowed from an installed Docuflex or the system.
const macPython = {
  version: '3.12.15',
  release: '20261013',
  archive: 'cpython-3.12.15+20261013-aarch64-apple-darwin-install_only.tar.gz',
  sha256: 'ba32036ad8f4c434d97a1ee7feef8b7edc0fac16777639b97e39c74a108e4440'
};
const conversionRequirements = join(repositoryRoot, 'scripts', 'requirements-conversion.txt');

async function provisionMacPython() {
  const root = join(cacheRoot, `python-${macPython.version}-${macPython.release}${profile.store ? '-app-store' : ''}`);
  const python = join(root, 'python');
  const executable = join(python, 'bin', 'python3.12');
  const ready = join(root, '.packages-installed');
  const requirements = await readFile(conversionRequirements, 'utf8') + (profile.store ? '\nargostranslate==1.11.0\n' : '');
  if (await exists(ready) && await readFile(ready, 'utf8') === requirements) return python;
  await mkdir(root, { recursive: true });
  const archivePath = join(cacheRoot, macPython.archive);
  if (!(await exists(archivePath))) {
    const url = `https://github.com/astral-sh/python-build-standalone/releases/download/${macPython.release}/${encodeURIComponent(macPython.archive)}`;
    console.log(`Downloading ${macPython.archive}`);
    await download(url, archivePath);
  }
  const actual = createHash('sha256').update(await readFile(archivePath)).digest('hex');
  if (actual !== macPython.sha256) {
    await rm(archivePath, { force: true });
    throw new Error(`Python checksum failed for ${macPython.archive}.`);
  }
  if (!(await exists(executable))) run('tar', ['-xzf', archivePath, '-C', root]);
  const selectedRequirements = profile.store ? join(root, 'store-requirements.txt') : conversionRequirements;
  if (profile.store) await writeFile(selectedRequirements, requirements);
  run(executable, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-warn-script-location', '-r', selectedRequirements]);
  await writeFile(ready, requirements);
  return python;
}

async function preparePythonRuntime() {
  const configured = process.env.DOCUFLEX_PYTHON_RUNTIME?.trim();
  const source = configured || (process.platform === 'darwin' ? await provisionMacPython() : '');
  if (!source || !(await exists(source))) {
    throw new Error('DOCUFLEX_PYTHON_RUNTIME must point to a self-contained native Python 3.12 runtime.');
  }
  const destination = join(resourcesRoot, 'runtime', 'python');
  if (process.platform === 'darwin' && !configured) {
    const sourceLibrary = join(source, 'lib', 'python3.12');
    await mkdir(join(destination, 'bin'), { recursive: true });
    await mkdir(join(destination, 'lib'), { recursive: true });
    await cp(join(source, 'bin', 'python3.12'), join(destination, 'bin', 'python3.12'));
    await cp(join(source, 'lib', 'libpython3.12.dylib'), join(destination, 'lib', 'libpython3.12.dylib'));
    await cp(sourceLibrary, join(destination, 'lib', 'python3.12'), {
      recursive: true,
      filter: (path) => !path.startsWith(join(sourceLibrary, 'site-packages'))
    });
    // Include native wheels, transitive dependencies and their licence metadata.
    await cp(join(sourceLibrary, 'site-packages'), join(destination, 'lib', 'python3.12', 'site-packages'), {
      recursive: true, filter: (path) => !path.includes('__pycache__')
    });
    await writeFile(join(destination, 'bin', 'python3'), '#!/bin/sh\nexec "$(dirname "$0")/python3.12" "$@"\n');
    run('chmod', ['+x', join(destination, 'bin', 'python3'), join(destination, 'bin', 'python3.12')]);
  } else {
    await cp(source, destination, { recursive: true, dereference: process.platform === 'win32' });
  }
  if (profile.store) {
    // Tk is never used. App Review flags _tkinter's Tcl references as
    // non-public API, so the Store runtime leaves out every Tk module.
    const library = join(destination, 'lib', 'python3.12');
    for (const entry of ['tkinter', 'idlelib', 'turtledemo', 'turtle.py']) await rm(join(library, entry), { recursive: true, force: true });
    for (const entry of await readdir(join(library, 'lib-dynload'))) {
      if (entry.startsWith('_tkinter')) await rm(join(library, 'lib-dynload', entry), { force: true });
    }
  }
  if (process.platform === 'linux') {
    // setup-python's interpreter depends on a shared library without a
    // relocatable RUNPATH. Scope its library path to Python, never the GUI.
    const launcher = join(destination, 'bin', 'python3');
    await rm(launcher, { force: true });
    await writeFile(launcher, '#!/bin/sh\nPYTHON_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)\nexport LD_LIBRARY_PATH="$PYTHON_ROOT/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"\nexec "$PYTHON_ROOT/bin/python3.12" "$@"\n');
    run('chmod', ['+x', launcher]);
  }
  const executable = process.platform === 'win32'
    ? join(destination, 'python.exe')
    : join(destination, 'bin', 'python3');
  if (!(await exists(executable))) throw new Error(`Bundled Python executable is missing: ${executable}`);
  run(executable, ['-c', 'import PIL, docx, lxml, openpyxl, pptx, xlsxwriter, pymupdf, fontTools'], { cwd: destination });
}


// The Mac package must contain real Office filters, not the old textutil shim.
async function prepareMacOffice() {
  const archive = 'LibreOffice_26.2.6_MacOS_aarch64.dmg';
  const checksum = '94bb3248df074c225490a8a6d1d9dc87c7d6783dbb7a8e9f0d0c3d94348552af';
  const image = join(cacheRoot, archive);
  const cachedApp = join(cacheRoot, 'libreoffice-26.2.6', 'LibreOffice.app');
  const ready = join(dirname(cachedApp), '.runtime-ready');
  if (!(await exists(ready))) {
    await rm(dirname(cachedApp), { recursive: true, force: true });
    if (!(await exists(image))) await download(`https://downloadarchive.documentfoundation.org/libreoffice/old/26.2.6.3/mac/aarch64/LibreOffice_26.2.6.3_MacOS_aarch64.dmg`, image);
    if (createHash('sha256').update(await readFile(image)).digest('hex') !== checksum) {
      await rm(image, { force: true });
      throw new Error('LibreOffice archive checksum failed.');
    }
    const mount = join(cacheRoot, `libreoffice-mount-${process.pid}`);
    await mkdir(mount, { recursive: true });
    run('hdiutil', ['attach', image, '-readonly', '-nobrowse', '-mountpoint', mount]);
    try {
      await mkdir(dirname(cachedApp), { recursive: true });
      await cp(join(mount, 'LibreOffice.app'), cachedApp, { recursive: true, verbatimSymlinks: true });
      await writeFile(ready, checksum);
    } finally {
      run('hdiutil', ['detach', mount]);
      await rm(mount, { recursive: true, force: true });
    }
  }
  const office = join(resourcesRoot, 'runtime', 'office', 'LibreOffice.app');
  await cp(cachedApp, office, { recursive: true, verbatimSymlinks: true });
  // LibreOffice's Quick Look extensions are only Finder previews. App Store
  // Connect requires every nested extension to carry Docuflex's own version.
  if (profile.store) {
    await rm(join(office, 'Contents', 'PlugIns'), { recursive: true, force: true });
    // The Aqua plug-in (needed even headless) links Apple's private CoreUI
    // framework without importing any symbol from it. App Review rejects the
    // link, so point that unused entry at a public framework instead.
    const plugin = join(office, 'Contents', 'Frameworks', 'libvclplug_osxlo.dylib');
    const coreUi = '/System/Library/PrivateFrameworks/CoreUI.framework/Versions/A/CoreUI';
    if (execFileSync('nm', ['-um', plugin], { encoding: 'utf8' }).includes('(from CoreUI)')) throw new Error('LibreOffice now imports CoreUI symbols; the Store relink is no longer safe.');
    run('install_name_tool', ['-change', coreUi, '/System/Library/Frameworks/Security.framework/Versions/A/Security', plugin]);
    // Relinking invalidates the signature and Apple Silicon kills unsigned
    // code. Sign ad hoc for the smoke tests; the final build re-signs it.
    run('codesign', ['--force', '--sign', '-', plugin]);
  }
}

async function copyRuntime(name, environmentName, fallback) {
  const configured = process.env[environmentName]?.trim();
  const source = configured || fallback;
  if (!source || !(await exists(source))) {
    throw new Error(`${environmentName} must point to the prepared native ${name} runtime for ${target}.`);
  }
  await cp(source, join(resourcesRoot, 'runtime', name), { recursive: true, dereference: true });
}

/** Compiles the Apple Vision OCR helper next to the bundled Tesseract. */
async function buildVisionOcr() {
  const output = join(resourcesRoot, 'runtime', 'ocr', 'bin', 'docuflex-vision-ocr');
  run('xcrun', [
    'swiftc', '-O', '-target', 'arm64-apple-macos26.0',
    join(desktopRoot, 'native', 'vision-ocr.swift'),
    '-o', output
  ]);
  run('codesign', ['--force', '--sign', '-', output]);
}

async function copyApplicationResources() {
  await cp(join(repositoryRoot, 'build'), join(resourcesRoot, 'frontend'), { recursive: true });
  if (!profile.store) {
    await cp(join(repositoryRoot, 'backend', 'out'), join(resourcesRoot, 'backend', 'out'), { recursive: true });
    await cp(join(repositoryRoot, 'backend', 'lib'), join(resourcesRoot, 'backend', 'lib'), { recursive: true });
  }
  await cp(join(repositoryRoot, 'backend', 'fonts'), join(resourcesRoot, 'backend', 'fonts'), { recursive: true });
  await mkdir(join(resourcesRoot, 'scripts'), { recursive: true });
  for (const file of await readdir(join(repositoryRoot, 'scripts'))) {
    if (file.endsWith('.py')) await cp(join(repositoryRoot, 'scripts', file), join(resourcesRoot, 'scripts', file));
  }
  await mkdir(join(resourcesRoot, 'runtime'), { recursive: true });
  await mkdir(join(resourcesRoot, 'licenses'), { recursive: true });
  await cp(join(desktopRoot, 'licenses', 'ollama-LICENSE.txt'), join(resourcesRoot, 'licenses', 'ollama-LICENSE.txt'));
  if (process.platform === 'win32') {
    await cp(join(desktopRoot, 'runtime', 'supervise.ps1'), join(resourcesRoot, 'runtime', 'supervise.ps1'));
  } else {
    await cp(join(desktopRoot, 'runtime', 'supervise.sh'), join(resourcesRoot, 'runtime', 'supervise.sh'));
  }

  const macPdfRuntime = process.platform === 'darwin' ? join(desktopRoot, 'vendor', 'pdf2htmlEX-macos-arm64') : '';
  const macOcrRuntime = process.platform === 'darwin' ? join(desktopRoot, 'vendor', 'ocr-macos-arm64') : '';
  await copyRuntime('pdf2htmlEX', 'DOCUFLEX_PDF2HTMLEX_RUNTIME', macPdfRuntime);
  await copyRuntime('ocr', 'DOCUFLEX_OCR_RUNTIME', macOcrRuntime);
  if (process.platform === 'darwin') { await buildVisionOcr(); await prepareOllamaRuntime(join(resourcesRoot, 'runtime', 'ollama')); }

  if (process.platform === 'darwin' && !process.env.DOCUFLEX_OFFICE_RUNTIME?.trim()) {
    const officeBin = join(resourcesRoot, 'runtime', 'office', 'bin');
    await mkdir(officeBin, { recursive: true });
    await prepareMacOffice();
    await cp(join(desktopRoot, 'runtime', 'soffice-macos.sh'), join(officeBin, 'soffice'));
  } else {
    await copyRuntime('office', 'DOCUFLEX_OFFICE_RUNTIME', '');
  }

  if (process.platform !== 'win32') {
    run('chmod', ['-R', 'u+rwX', join(resourcesRoot, 'runtime')]);
    for (const executable of [
      join(resourcesRoot, 'runtime', 'supervise.sh'),
      join(resourcesRoot, 'runtime', 'office', 'bin', 'soffice'),
      join(resourcesRoot, 'runtime', 'office', 'program', 'soffice'),
      join(resourcesRoot, 'runtime', 'pdf2htmlEX', 'bin', 'pdf2htmlEX'),
      join(resourcesRoot, 'runtime', 'ocr', 'bin', 'pdftoppm'),
      join(resourcesRoot, 'runtime', 'ocr', 'bin', 'pdfunite'),
      join(resourcesRoot, 'runtime', 'ocr', 'bin', 'tesseract')
    ]) {
      if (await exists(executable)) run('chmod', ['+x', executable]);
    }
  }
}

async function generateIcons() {
  const source = join(repositoryRoot, 'public', 'macos-icon-iOS-Default-1024x1024@1x.png');
  const iconRoot = join(tauriRoot, 'icons');
  await rm(iconRoot, { recursive: true, force: true });
  const tauriCli = join(desktopRoot, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
  run(process.execPath, [tauriCli, 'icon', source, '--output', iconRoot], { cwd: desktopRoot });
}

async function writeRuntimeManifest() {
  const manifest = {
    target,
    generatedAt: new Date().toISOString(),
    node: nodeVersion,
    distribution: profile.distribution,
    pdfBackend: profile.store ? 'native-image' : 'jvm',
    ...(profile.store ? {} : { java: '17 (jlink)' }),
    python: '3.12',
    pdf2htmlEX: process.platform === 'win32' ? '0.14.6 native static' : '0.18.8.rc1',
    ocr: 'Tesseract with eng, deu, and osd data',
    offline: true
  };
  await writeFile(join(resourcesRoot, 'RUNTIME.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

async function writeDesktopShell() {
  await rm(distRoot, { recursive: true, force: true });
  await mkdir(distRoot, { recursive: true });
  await writeFile(join(distRoot, 'index.html'), `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Docuflex</title>
  </head>
  <body></body>
</html>
`);
}

// PDF to LaTeX compiles with Tectonic: one self-contained binary, pinned and
// verified by checksum. It fetches the TeX packages a document needs on first
// use and keeps them in the user's cache.
const tectonicVersion = '0.17.0';
const tectonicBuilds = {
  'darwin-arm64': { triple: 'aarch64-apple-darwin', extension: 'tar.gz', sha256: 'a3f1cac7c5678f01661a92212f58480ae3b0634115d880dbc59e2953ded45667' },
  'win32-x64': { triple: 'x86_64-pc-windows-msvc', extension: 'zip', sha256: 'f61ce51f0b0ade1015b7de7ef368541c5424e9756ecbd0d7af97d6d48030845f' },
  // Static musl build: the gnu one needs glibc 2.39, newer than the Ubuntu 22.04 build runner and many desktops.
  'linux-x64': { triple: 'x86_64-unknown-linux-musl', extension: 'tar.gz', sha256: '8533d07f9ccbd7a65824b9e0459041bca34af1eb33daba48f59215593753a3b7' }
};

async function prepareTectonicRuntime() {
  const build = tectonicBuilds[target];
  if (!build) throw new Error(`No Tectonic build is pinned for ${target}.`);
  const archiveName = `tectonic-${tectonicVersion}-${build.triple}.${build.extension}`;
  const archivePath = join(cacheRoot, archiveName);
  if (!(await exists(archivePath))) {
    console.log(`Downloading ${archiveName}`);
    await download(`https://github.com/tectonic-typesetting/tectonic/releases/download/tectonic%40${tectonicVersion}/${archiveName}`, archivePath);
  }
  const actual = createHash('sha256').update(await readFile(archivePath)).digest('hex');
  if (actual !== build.sha256) {
    await rm(archivePath, { force: true });
    throw new Error(`Tectonic checksum failed for ${archiveName}.`);
  }
  const destination = join(resourcesRoot, 'runtime', 'tectonic');
  await mkdir(destination, { recursive: true });
  run('tar', ['-xf', archivePath, '-C', destination]);
  const executable = join(destination, process.platform === 'win32' ? 'tectonic.exe' : 'tectonic');
  if (!(await exists(executable))) throw new Error(`Bundled Tectonic executable is missing: ${executable}`);
  if (process.platform !== 'win32') run('chmod', ['+x', executable]);
}

async function main() {
  if (!supportedTargets.has(target)) throw new Error(`Unsupported desktop build target: ${target}`);
  await mkdir(cacheRoot, { recursive: true });
  await rm(resourcesRoot, { recursive: true, force: true });
  await rm(join(profile.target, 'release', 'resources'), { recursive: true, force: true });
  await mkdir(resourcesRoot, { recursive: true });

  runNpm(['run', 'build'], { env: {
    DOCUFLEX_DESKTOP_ORIGIN: `http://127.0.0.1:${profile.port}`
  } });
  runNpm(['run', 'backend:compile']);
  await copyApplicationResources();
  if (profile.store) {
    async function removeJavaFiles(directory) {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await removeJavaFiles(path);
        else if (/\.(jar|class)$/i.test(entry.name)) await rm(path);
      }
    }
    await removeJavaFiles(resourcesRoot);
  }
  await prepareNodeRuntime();
  if (!profile.store) await prepareJavaRuntime();
  await preparePythonRuntime();
  if (profile.store) await prepareStoreNativeBackend(resourcesRoot);
  await prepareTectonicRuntime();
  if (profile.store) await prepareStoreTexBundle(resourcesRoot);
  await generateIcons();
  await writeRuntimeManifest();
  await writeDesktopShell();
  if (profile.store) {
    const edited = await scrubStoreText(resourcesRoot);
    console.log(`Store text cleanup: edited ${edited.length} files.`);
    const left = findForbidden(resourcesRoot);
    if (left.length) throw new Error(`App Review would reject these Store resources:\n${left.join('\n')}`);
  }
}

await main();
