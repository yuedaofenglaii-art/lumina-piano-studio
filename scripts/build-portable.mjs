import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const args = new Set(process.argv.slice(2));
const shouldZip = args.has('--zip');
const skipBuild = args.has('--skip-build');

const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const version = pkg.version || '0.1.0';

const releaseExe = path.join(
  rootDir,
  'src-tauri',
  'target',
  'release',
  'lumina-piano-studio.exe',
);
const srcResourcesDir = path.join(rootDir, 'src-tauri', 'resources');
const portableDir = path.join(rootDir, 'release', 'Lumina-Piano-Studio-Portable');
const portableExe = path.join(portableDir, 'lumina-piano-studio.exe');
const portableResourcesDir = path.join(portableDir, 'resources');
const zipPath = path.join(
  rootDir,
  'release',
  `Lumina-Piano-Studio-v${version}-Windows-Portable.zip`,
);

function run(command, cmdArgs, options = {}) {
  const res = spawnSync(command, cmdArgs, {
    cwd: rootDir,
    stdio: 'inherit',
    shell: false,
    ...options,
  });
  if (res.error) {
    console.error(`[build-portable] 执行失败: ${command}`, res.error);
    process.exit(1);
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function syncDirIncremental(src, dst) {
  let copied = 0;
  let skipped = 0;

  function walk(curSrc, curDst) {
    fs.mkdirSync(curDst, { recursive: true });
    for (const entry of fs.readdirSync(curSrc, { withFileTypes: true })) {
      const s = path.join(curSrc, entry.name);
      const d = path.join(curDst, entry.name);
      if (entry.isDirectory()) {
        walk(s, d);
      } else if (entry.isFile()) {
        const sStat = fs.statSync(s);
        let needCopy = true;
        if (fs.existsSync(d)) {
          const dStat = fs.statSync(d);
          if (dStat.size === sStat.size && Math.abs(dStat.mtimeMs - sStat.mtimeMs) < 2000) {
            needCopy = false;
          }
        }
        if (needCopy) {
          fs.copyFileSync(s, d);
          fs.utimesSync(d, sStat.atime, sStat.mtime);
          copied += 1;
        } else {
          skipped += 1;
        }
      }
    }
  }

  walk(src, dst);
  return { copied, skipped };
}

console.log('=== Lumina Piano Studio 正式便携版发布流程 ===');

if (!skipBuild) {
  console.log('\n[1/3] 使用 Tauri 正式离线模式构建前端 + Rust Release (custom-protocol)...');
  if (process.platform === 'win32') {
    run('cmd.exe', ['/c', 'npm.cmd', 'run', 'app:build']);
  } else {
    run('npm', ['run', 'app:build']);
  }
}

if (!fs.existsSync(releaseExe)) {
  console.error(`[错误] 未找到编译产物: ${releaseExe}`);
  process.exit(1);
}

console.log('\n[2/3] 同步正式版可执行文件与音色资源到 release/Lumina-Piano-Studio-Portable ...');
fs.mkdirSync(portableDir, { recursive: true });

try {
  fs.copyFileSync(releaseExe, portableExe);
} catch (err) {
  console.error(
    `[错误] 无法更新 ${portableExe}。请先关闭正在运行的 Lumina Piano Studio 窗口后再重试。`,
  );
  console.error(err?.message ?? err);
  process.exit(1);
}

const innerBat = path.join(portableDir, '启动 Lumina 钢琴工坊.bat');
if (!fs.existsSync(innerBat)) {
  fs.writeFileSync(innerBat, '@echo off\r\nstart "" "%~dp0lumina-piano-studio.exe"\r\n', 'utf8');
}

if (fs.existsSync(srcResourcesDir)) {
  const { copied, skipped } = syncDirIncremental(srcResourcesDir, portableResourcesDir);
  console.log(`  resources 增量同步完成: 更新 ${copied} 个文件, 跳过未变动 ${skipped} 个文件`);
}

const exeSizeMb = (fs.statSync(portableExe).size / (1024 * 1024)).toFixed(2);
console.log(`  已更新便携版程序: ${portableExe} (${exeSizeMb} MB)`);

if (shouldZip) {
  console.log(`\n[3/3] 正在重新打包便携压缩包: ${zipPath} ...`);
  if (fs.existsSync(zipPath)) {
    fs.unlinkSync(zipPath);
  }
  run('powershell.exe', [
    '-NoProfile',
    '-Command',
    `Compress-Archive -Path '${portableDir}' -DestinationPath '${zipPath}' -Force`,
  ]);
  const zipSizeMb = (fs.statSync(zipPath).size / (1024 * 1024)).toFixed(1);
  console.log(`  压缩包已生成: ${zipPath} (${zipSizeMb} MB)`);
} else {
  console.log('\n[3/3] 跳过压缩包打包（如需刷新 .zip 请运行 npm.cmd run app:portable:zip）');
}

console.log('\n✅ 正式便携版已就绪，双击根目录「启动 Lumina 钢琴工坊.bat」即可离线启动。');
