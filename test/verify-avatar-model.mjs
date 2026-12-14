#!/usr/bin/env node
/**
 * verify-avatar-model.mjs —— 「按模型的助手头像」（issue #410）的聚焦判据。
 *
 * 六件容易「看起来对、实际不对」的事，每条都配**能判红的负对照**：
 *   ① **键的形状与消毒**：`<provider>/<model>` 才收，文件名必须是 `model-<stamp>.<ext>`；
 *      坏项**逐条丢弃**而不是整表作废（一条坏键不该清掉用户其它模型）；表项上限生效。
 *   ② **前缀隔离**：`model-*` 与全局的 `(user|ai)-*` 互不相交 —— 这是「不动既有读法」的物理前提。
 *   ③ **模型优先、回落全局**：装饰层对助手侧先问模型、没有才用全局；用户侧**永不**问模型。
 *   ④ **默认关**：开关关着时，模型层不产出任何 URL（= 与改动前逐字节一致）。
 *   ⑤ **回收按引用集合**：不在 `avatarModelImages` 全部值里的 `model-*` 文件才是孤儿；
 *      被两个模型共用的文件在解绑其一时**不得**被删。
 *   ⑥ **设置面登记齐**：两个新键在 KINDS / DEFAULTS / mascot 命名空间 / 重置划分 /
 *      预设排除段各就各位（漏一处 = 用户改了不生效或套预设被抹掉）。
 *
 * 需要的环境：无（纯 node，不联网、不起宿主进程）。
 * Usage: node test/verify-avatar-model.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCheck } from './tools/assert-harness.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const { check, stats } = createCheck();

const schemaMod = await import(pathToFileURL(join(ROOT, 'lib', 'settings-schema.js')).href);
const {
  DEFAULTS, KINDS, MODEL_AVATAR_FILE_RE, MODEL_AVATAR_KEY_RE, AVATAR_MODEL_MAX,
  sanitizeFromSchema, SETTINGS_NAMESPACES, RESET_TABS, PRESET_EXCLUDED_KEYS,
} = schemaMod;

// ── ① 键的形状与消毒 ─────────────────────────────────────────────────────────
{
  const good = { 'deepseek/deepseek-chat': 'model-abc12.png', 'llama.cpp/qwen.7b': 'model-zz9x.webp' };
  const got = sanitizeFromSchema({ avatarModelImages: good }, 'host').avatarModelImages;
  check('① 合法键值原样保留（provider/model + model-<stamp>.<ext>）',
    got['deepseek/deepseek-chat'] === 'model-abc12.png' && got['llama.cpp/qwen.7b'] === 'model-zz9x.webp',
    JSON.stringify(got));
  // 负对照：每一条坏法都必须被丢掉，而旁边的合法项必须留下
  const mixed = {
    'deepseek/ok': 'model-abc12.png',
    'no-slash': 'model-abc12.png',                 // 键少一段
    'a/b/c': 'model-abc12.png',                    // 键多一段
    'x/../../etc/passwd': 'model-abc12.png',       // 键里带穿越
    'x/y': '../secret.png',                        // 文件名穿越
    'x/z': 'model-abc12.exe',                      // 扩展名不在白名单
    'x/w': 'user-abc12.png',                       // 用了全局那张的前缀
    'x/v': 42,                                    // 值不是字符串
  };
  const san = sanitizeFromSchema({ avatarModelImages: mixed }, 'host').avatarModelImages;
  check('① 负对照：坏键 / 坏值逐条丢弃，合法项不受牵连',
    Object.keys(san).length === 1 && san['deepseek/ok'] === 'model-abc12.png',
    JSON.stringify(san));
  // 上限：超出的截断，且不会因为超限而整表作废
  const many = {};
  for (let i = 0; i < AVATAR_MODEL_MAX + 5; i++) many['p/m' + i] = 'model-abc12.png';
  const capped = sanitizeFromSchema({ avatarModelImages: many }, 'host').avatarModelImages;
  check('① 表项上限生效（超出截断）', Object.keys(capped).length === AVATAR_MODEL_MAX,
    Object.keys(capped).length + ' / max ' + AVATAR_MODEL_MAX);
  // 非对象输入 ⇒ 空表（不是抛、也不是把数组当表）
  check('① 负对照：非对象输入折成空表',
    Object.keys(sanitizeFromSchema({ avatarModelImages: [1, 2] }, 'host').avatarModelImages).length === 0
    && Object.keys(sanitizeFromSchema({ avatarModelImages: 'x' }, 'host').avatarModelImages).length === 0);
}

// ── ② 前缀隔离 ──────────────────────────────────────────────────────────────
{
  const model = 'model-abc12.png';
  const globals = ['user-abc12.png', 'ai-abc12.png'];
  check('② model-* 与全局 (user|ai)-* 互不相交（既有 avatarPath 读法零改动的前提）',
    MODEL_AVATAR_FILE_RE.test(model) && globals.every((g) => !MODEL_AVATAR_FILE_RE.test(g)));
  // 负对照：把前缀改掉就不再是合法模型图
  check('② 负对照：user-/ai- 前缀不被当成模型图',
    !MODEL_AVATAR_FILE_RE.test('user-abc12.png') && !MODEL_AVATAR_FILE_RE.test('ai-abc12.png'));
  check('② 负对照：键正则拒绝空段与三段',
    !MODEL_AVATAR_KEY_RE.test('/x') && !MODEL_AVATAR_KEY_RE.test('x/') && !MODEL_AVATAR_KEY_RE.test('a/b/c')
    && MODEL_AVATAR_KEY_RE.test('a/b'));
}

// ── ③④ 装饰层的取值顺序（在隔离的假 DOM 里跑真模块）────────────────────────
{
  // 只取本模块：内联后同作用域，单独 import 时靠 globalThis 补外界。
  const layerMod = await import(pathToFileURL(join(ROOT, 'src', 'extensions', 'avatar-layer.js')).href);
  // 模型键解析模块也在这里被真求值：它只读 document，没有 DOM 时 resolve 返回最近观测值（空串），
  // 订阅在没有 MutationObserver 的环境里退化成"不建观察者"而不是抛错。
  const keyMod = await import(pathToFileURL(join(ROOT, 'src', 'core', 'model-key.js')).href);
  check('③ 模型键模块无 DOM 时零抛错（resolve 返回空串，订阅可取消）',
    keyMod.resolveModelKey() === '' && (() => {
      const off = keyMod.subscribeModelKey(() => {});
      off();
      return true;
    })());
  const prev = {
    selection: globalThis.selection, apiUrl: globalThis.apiUrl,
    resolveModelKey: globalThis.resolveModelKey, modelAvatarFileFor: globalThis.modelAvatarFileFor,
    weBody: globalThis.weBody, weClampTo: globalThis.weClampTo,
  };
  globalThis.apiUrl = (p) => '/wallpaper-engine' + String(p || '');
  globalThis.weClampTo = (v, lo, hi, def) => {
    const n = Number(v);
    return isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def;
  };
  globalThis.weBody = () => null;
  let modelAsked = 0;
  globalThis.resolveModelKey = () => 'deepseek/deepseek-chat';
  globalThis.modelAvatarFileFor = (sel, key) => {
    modelAsked++;
    return (sel && sel.avatarModelEnabled === true && key === 'deepseek/deepseek-chat')
      ? 'model-abc12.png' : '';
  };
  try {
    // ④ 默认关 ⇒ 模型层不给 URL（与改动前一致）
    globalThis.selection = { avatarModelEnabled: false, avatarAiImage: 'ai-abc12.png' };
    const offAi = layerMod.avatarImageUrl('ai');
    check('④ 默认关：全局那张照旧（模型层不产出 URL）',
      offAi.includes('/avatar/ai'), offAi);
    // ③ 打开 ⇒ 助手侧走模型；用户侧永不问模型
    globalThis.selection = { avatarModelEnabled: true, avatarUserImage: 'user-abc12.png' };
    const askedBefore = modelAsked;
    layerMod.avatarImageUrl('user');
    check('③ 用户侧不参与模型层（一次都不问）', modelAsked === askedBefore,
      'asked=' + (modelAsked - askedBefore));
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k]; else globalThis[k] = v;
    }
  }
}

// ── ⑤ 回收按引用集合（跑真路由：隔离数据目录 + 假设置）──────────────────────
{
  const iso = mkdtempSync(join(tmpdir(), 'we-avatar-model-'));
  const avatarsDir = join(iso, 'avatars');
  mkdirSync(avatarsDir, { recursive: true });
  const shared = 'model-shared.png';
  const solo = 'model-solo.png';
  const orphan = 'model-orphan.png';
  for (const n of [shared, solo, orphan]) writeFileSync(join(avatarsDir, n), 'x');
  writeFileSync(join(avatarsDir, 'user-keep.png'), 'x');   // 全局那张：绝不能被回收
  const { registerAvatarModelRoutes } = await import(
    pathToFileURL(join(ROOT, 'packages', 'mascot-avatar', 'lib', 'routes', 'avatar-model.js')).href);
  const routes = [];
  const webServer = { register: (r) => { routes.push(r); return () => {}; } };
  // 两个模型共用 shared：解绑其中一个不得删它。
  const settings = { avatarModelImages: { 'a/m1': shared, 'b/m2': shared, 'c/m3': solo } };
  registerAvatarModelRoutes(webServer, {
    disposers: [], base: '/wallpaper-engine', serveFile: () => {},
    avatarDir: () => avatarsDir,
    MODEL_AVATAR_FILE_RE, MODEL_AVATAR_KEY_RE, AVATAR_EXT: { 'image/png': 'png' },
    AVATAR_MAX_BYTES: 1024, readConfig: () => settings,
    atomicWriteFileP: async () => {}, armBodyIdleTimeout: () => {}, lingerClose: () => {},
    http: { sendJson: (res, code, payload) => { res._code = code; res._payload = payload; }, bodyReader: () => ({ onData: () => {}, buf: () => Buffer.alloc(0) }) },
  });
  const route = routes[0];
  const res = { setHeader() {}, end() {} };
  await route.handler({ method: 'POST', url: '/wallpaper-engine/avatar-model/gc', headers: {} }, res);
  const left = readdirSync(avatarsDir).sort();
  check('⑤ 回收：只删无引用的 model-*（共用的与全局那张都留着）',
    !left.includes(orphan) && left.includes(shared) && left.includes(solo) && left.includes('user-keep.png'),
    left.join(','));
  // 负对照：设置读不出来 ⇒ 整轮不清（宁可留垃圾，也不误删用户的脸）
  writeFileSync(join(avatarsDir, orphan), 'x');
  registerAvatarModelRoutes(webServer, {
    disposers: [], base: '/wallpaper-engine', serveFile: () => {},
    avatarDir: () => avatarsDir,
    MODEL_AVATAR_FILE_RE, MODEL_AVATAR_KEY_RE, AVATAR_EXT: {}, AVATAR_MAX_BYTES: 1024,
    readConfig: () => { throw new Error('boom'); },
    atomicWriteFileP: async () => {}, armBodyIdleTimeout: () => {}, lingerClose: () => {},
    http: { sendJson: (r, code) => { r._code = code; }, bodyReader: () => ({}) },
  });
  await routes[1].handler({ method: 'POST', url: '/wallpaper-engine/avatar-model/gc', headers: {} }, res);
  check('⑤ 负对照：设置读不出 ⇒ 一个文件都不删',
    readdirSync(avatarsDir).includes(orphan), readdirSync(avatarsDir).join(','));
  rmSync(iso, { recursive: true, force: true });
}

// ── ⑥ 设置面登记齐 ──────────────────────────────────────────────────────────
{
  const inDefaults = Object.prototype.hasOwnProperty.call(DEFAULTS, 'avatarModelEnabled')
    && DEFAULTS.avatarModelEnabled === false
    && Object.prototype.hasOwnProperty.call(DEFAULTS, 'avatarModelImages');
  const inKinds = KINDS.avatarModelEnabled && KINDS.avatarModelEnabled.kind === 'boolFalse'
    && KINDS.avatarModelImages && KINDS.avatarModelImages.kind === 'modelAvatarMap';
  const inNs = (SETTINGS_NAMESPACES.mascot || []).includes('avatarModelEnabled')
    && (SETTINGS_NAMESPACES.mascot || []).includes('avatarModelImages');
  const inReset = RESET_TABS.extensions.includes('avatarModelEnabled')
    && RESET_TABS.extensions.includes('avatarModelImages');
  const inPresetExcluded = PRESET_EXCLUDED_KEYS.includes('avatarModelEnabled')
    && PRESET_EXCLUDED_KEYS.includes('avatarModelImages');
  check('⑥ 两个新键：DEFAULTS / KINDS / mascot 命名空间 / 重置划分 / 预设排除段五处齐',
    inDefaults && inKinds && inNs && inReset && inPresetExcluded,
    'def=' + inDefaults + ' kinds=' + inKinds + ' ns=' + inNs + ' reset=' + inReset + ' excl=' + inPresetExcluded);
  // 负对照：预设的 settings 段里不许出现它们（否则套用预设会抹掉用户配的表）
  const presetSan = schemaMod.sanitizePresetValues({ avatarModelImages: { 'a/b': 'model-abc12.png' } });
  check('⑥ 负对照：预设正文不携带这两个键', !('avatarModelImages' in presetSan) && !('avatarModelEnabled' in presetSan));
}

if (stats.failed) { console.log('\nAVATAR MODEL FAIL — ' + stats.failed + ' check(s) failed'); process.exit(1); }
console.log('\nALL AVATAR MODEL CHECKS PASSED (' + stats.passed + ')');
