// 跑完把设备还原：关掉宿主应用并回到桌面。
//
// 为什么放在 run-full 而不是每条用例的 afterAll：
//   用例是「一条一个 YAML」，逐个加收尾容易漏；单跑、整包跑、页面点运行、Jenkins
//   定时四条路径也会出现行为分叉。收尾清理与测试内容无关，在流程末尾统一做一次即可。
//
// 用法：
//   node scripts/reset-device.mjs --channel douyin
//   node scripts/reset-device.mjs --package com.ss.android.ugc.aweme
//
// 包名来源优先级：--package > HOST_PACKAGE 环境变量 > 渠道适配器的 defaultHostPackage。
// 设备来源：ANDROID_DEVICE_ID（环境变量或 .env），不填则用 adb 的默认设备。
//
// 这是保洁步骤，失败只打印原因、不参与 run-full 的退出码判定。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = process.cwd();
const args = process.argv.slice(2);

/** 取某个参数的全部值（--channel 可以传多次）。 */
function valuesOf(flag) {
  const list = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1]) list.push(args[index + 1]);
  }
  return list;
}

// run-full 自己不会加载 .env（那是 Midscene 测试进程的职责），
// 这里补读一次，保证 ANDROID_DEVICE_ID / HOST_PACKAGE 手写在 .env 里也生效。
function loadEnvFile() {
  const file = resolve(root, '.env');
  if (!existsSync(file)) return {};
  const values = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    const value = match[2].replace(/^["']|["']$/g, '');
    if (value) values[match[1]] = value;
  }
  return values;
}

const fileEnv = loadEnvFile();
const envValue = (name) => process.env[name] || fileEnv[name] || '';

const deviceId = envValue('ANDROID_DEVICE_ID');
const adbPrefix = deviceId ? ['-s', deviceId] : [];

function adb(adbArgs, label) {
  const result = spawnSync('adb', [...adbPrefix, ...adbArgs], { encoding: 'utf8' });
  if (result.error) {
    console.log(`--- ${label}失败：${result.error.message}`);
    return false;
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().split(/\r?\n/)[0];
    console.log(`--- ${label}失败${detail ? '：' + detail : ''}`);
    return false;
  }
  return true;
}

const packages = new Set();
for (const item of valuesOf('--package')) {
  for (const name of item.split(',')) {
    const trimmed = name.trim();
    if (trimmed) packages.add(trimmed);
  }
}
const envPackage = envValue('HOST_PACKAGE');
if (envPackage) packages.add(envPackage);

for (const channel of valuesOf('--channel')) {
  const file = resolve(root, 'platforms', `${channel}.ts`);
  if (!existsSync(file)) {
    console.log(`--- 未知渠道 ${channel}：platforms/${channel}.ts 不存在`);
    continue;
  }
  try {
    const module = await import(`file://${file.replace(/\\/g, '/')}`);
    const adapter = Object.values(module)[0];
    if (adapter?.defaultHostPackage) packages.add(adapter.defaultHostPackage);
    else console.log(`--- 渠道 ${channel} 没有 defaultHostPackage，跳过`);
  } catch (error) {
    console.log(`--- 读取渠道 ${channel} 失败：${error.message}`);
  }
}

if (packages.size === 0) {
  console.log('设备还原跳过：没有可用的宿主包名（传 --channel 或 --package）');
  process.exit(1);
}

console.log(
  `设备还原${deviceId ? '（设备 ' + deviceId + '）' : ''}：关闭 ${[...packages].join(', ')} 并回到桌面`,
);

let failed = false;
for (const name of packages) {
  if (!adb(['shell', 'am', 'force-stop', name], `关闭 ${name} `)) failed = true;
}
if (!adb(['shell', 'input', 'keyevent', 'KEYCODE_HOME'], '回到桌面 ')) failed = true;

// 打印当前前台界面，方便确认真的回到了桌面；查不到也不算失败
const foreground = spawnSync(
  'adb',
  [
    ...adbPrefix,
    'shell',
    "dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity'",
  ],
  { encoding: 'utf8' },
);
const line = (foreground.stdout || '')
  .split(/\r?\n/)
  .map((item) => item.trim())
  .filter(Boolean)
  .pop();
if (line) console.log(`--- 当前界面：${line}`);

process.exitCode = failed ? 1 : 0;
