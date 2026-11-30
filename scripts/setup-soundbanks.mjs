import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

// Soundbank assets are decoupled from app patch/minor releases so unchanged 400 MB
// sample packs do not need to be re-uploaded on every app release.
const SOUNDBANKS_VERSION = '0.1.0';

const DEFAULT_URL =
  process.env.LUMINA_SOUNDBANKS_URL ||
  `https://github.com/yuedaofenglaii-art/lumina-piano-studio/releases/download/v${SOUNDBANKS_VERSION}/lumina-soundbanks-v${SOUNDBANKS_VERSION}.zip`;

const resourcesDir = path.join(rootDir, 'src-tauri', 'resources');
const sf2Path = path.join(resourcesDir, 'generaluser-gs', 'GeneralUser GS v1.471.sf2');
const samplesDir = path.join(resourcesDir, 'salamander', 'Samples');

const args = new Set(process.argv.slice(2));
const force = args.has('--force');

function hasSoundbanks() {
  if (!fs.existsSync(sf2Path) || !fs.existsSync(samplesDir)) {
    return false;
  }
  const flacs = fs.readdirSync(samplesDir).filter((f) => f.toLowerCase().endsWith('.flac'));
  return flacs.length >= 300;
}

function extractZip(zipFile, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  // Prefer built-in bsdtar (Windows 10/11, macOS, Linux) for speed and low memory usage
  const tarRes = spawnSync('tar', ['-xf', zipFile, '-C', destDir], {
    stdio: 'inherit',
    shell: false,
  });
  if (!tarRes.error && tarRes.status === 0) {
    return;
  }
  if (process.platform === 'win32') {
    const psRes = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Expand-Archive -Path '${zipFile}' -DestinationPath '${destDir}' -Force`,
      ],
      { stdio: 'inherit', shell: false },
    );
    if (!psRes.error && psRes.status === 0) {
      return;
    }
  }
  throw new Error(`解压失败，请手动将 ${zipFile} 解压到 ${destDir}`);
}

async function downloadFile(url, destFile) {
  console.log(`[setup-soundbanks] 正在下载音色包:\n  ${url}`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`下载失败 (HTTP ${res.status} ${res.statusText}): ${url}`);
  }

  const totalBytes = Number(res.headers.get('content-length') || 0);
  let downloaded = 0;
  let lastPercent = -1;

  const reader = Readable.fromWeb(res.body);
  reader.on('data', (chunk) => {
    downloaded += chunk.length;
    if (totalBytes > 0) {
      const pct = Math.floor((downloaded / totalBytes) * 100);
      if (pct !== lastPercent && (pct % 5 === 0 || pct === 100)) {
        lastPercent = pct;
        const curMb = (downloaded / 1024 / 1024).toFixed(1);
        const totMb = (totalBytes / 1024 / 1024).toFixed(1);
        process.stdout.write(`\r  进度: ${pct}% (${curMb} / ${totMb} MB)`);
      }
    }
  });

  await pipeline(reader, fs.createWriteStream(destFile));
  if (totalBytes > 0) {
    process.stdout.write('\n');
  }
}

async function main() {
  if (!force && hasSoundbanks()) {
    console.log('[setup-soundbanks] 本地音色库已完整存在，跳过下载（如需重下请加 --force）。');
    return;
  }

  const tmpZip = path.join(rootDir, `.lumina-soundbanks-v${SOUNDBANKS_VERSION}.tmp.zip`);
  try {
    await downloadFile(DEFAULT_URL, tmpZip);
    console.log(`[setup-soundbanks] 正在解压到 ${resourcesDir} ...`);
    extractZip(tmpZip, resourcesDir);
  } finally {
    if (fs.existsSync(tmpZip)) {
      fs.unlinkSync(tmpZip);
    }
  }

  if (!hasSoundbanks()) {
    throw new Error('解压完成但未检测到预期音色文件，请检查压缩包结构。');
  }

  console.log('✅ 音色库准备完成！现在可以运行 npm run app:dev 或 npm run check。');
}

main().catch((err) => {
  console.error(`\n[setup-soundbanks] 失败: ${err.message}`);
  console.error(
    '提示：若网络受限，也可直接从 GitHub Releases 手动下载 lumina-soundbanks-*.zip 并解压至 src-tauri/resources/。',
  );
  process.exit(1);
});
