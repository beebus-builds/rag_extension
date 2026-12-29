/**
 * Build the Android mobile app: bundles the mobile web assets, runs the Gradle
 * release build (signed with android/keystore/deepseek-ide.jks) and copies the
 * APK to the repository root as DeepSeek-IDE-Mobile-<version>.apk.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const androidDir = path.join(root, 'android');

function run(cmd, args, opts = {}) {
  // Only .bat/.cmd files need a shell on Windows; node.exe paths with spaces
  // must be spawned directly or the shell splits them at "C:\Program Files".
  const needsShell = !!opts.shell || /\.(bat|cmd)$/i.test(cmd);
  const res = spawnSync(needsShell && /\s/.test(cmd) ? `"${cmd}"` : cmd, args, {
    stdio: 'inherit',
    shell: needsShell,
    cwd: opts.cwd || root,
    env: { ...process.env, ...(opts.env || {}) },
  });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`${cmd} exited with code ${res.status}`);
}

// 1. Bundle mobile/main.js + copy index.html/styles.css into android assets.
run(process.execPath, [path.join(root, 'scripts', 'build-mobile.js')]);

// 2. Build the signed release APK with the system Gradle installation.
const env = {};
if (!process.env.ANDROID_HOME && fs.existsSync('C:\\Android\\Sdk')) env.ANDROID_HOME = 'C:\\Android\\Sdk';
if (!process.env.ANDROID_SDK_ROOT && env.ANDROID_HOME) env.ANDROID_SDK_ROOT = env.ANDROID_HOME;
const gradle = process.env.GRADLE_CMD
  || (process.platform === 'win32' && fs.existsSync('C:\\Android\\gradle-8.7\\bin\\gradle.bat')
    ? 'C:\\Android\\gradle-8.7\\bin\\gradle.bat'
    : 'gradle');
run(gradle, ['assembleRelease', '--no-daemon'], { cwd: androidDir, env });

// 3. Copy the APK next to the desktop installers.
const gradleFile = fs.readFileSync(path.join(androidDir, 'app', 'build.gradle'), 'utf8');
const version = (gradleFile.match(/versionName\s+"([^"]+)"/) || [])[1] || '0.0.0';
const outDir = path.join(androidDir, 'app', 'build', 'outputs', 'apk', 'release');
const apks = fs.existsSync(outDir) ? fs.readdirSync(outDir).filter((f) => f.endsWith('.apk')) : [];
if (!apks.length) throw new Error(`No APK found in ${outDir}`);
const src = path.join(outDir, apks[0]);
const dest = path.join(root, `DeepSeek-IDE-Mobile-${version}.apk`);
fs.copyFileSync(src, dest);
console.log(`APK written to ${dest} (${(fs.statSync(dest).size / 1024 / 1024).toFixed(2)} MB)`);
