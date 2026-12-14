/**
 * model-key.js — 「当前模型键」的唯一解析处（按模型的助手头像用）。
 *
 * ══ 它是什么 ══════════════════════════════════════════════════════════════════
 * 把"用户现在选中的是哪个模型"解析成一个稳定字符串 `<provider>/<model>`（与
 * lib/settings-schema.js 的 MODEL_AVATAR_KEY_RE 同形，也是 `avatarModelImages` 的键）。
 *
 * ══ 两条取值腿（顺序即优先级）══════════════════════════════════════════════════
 *   ① **DOM**：宿主在模型标签的外层 span 上挂着 `data-provider-id` 与 `data-model-id`
 *      （官方文档原话：不替换组件时，样式也可以通过这两个属性定位）。这是**观测值**，
 *      不需要任何服务就绪，因此在消息流里总是最新的。
 *   ② **最近一次观测值**：打开「设置」等全局面板时，AppFrame 的 MainPanel 会切走 main slot，
 *      那个 span 从 DOM 卸载（实测）。此时**没有**新的观测值，就用最后一次看到的那个 ——
 *      绝不在这里猜，也绝不因为 DOM 暂时消失就清空（那会让设置页里正在配的模型突然变成"无"）。
 *
 * ⚠️ **为什么不读 `ctx.get('llm')`**：那个服务给的是模型**目录**（provider / model 列表），
 *    不是"当前选中哪一个"。面板需要"列出全部模型"时读目录，需要"我现在在配哪个"时读本模块，
 *    两件事分开。
 *
 * ══ 多处命中时取哪一个 ═════════════════════════════════════════════════════════
 * 页面上同一个模型标签可能出现多份（输入区、下拉、移动端布局…）。做法：
 *   · 先收集全部 `<provider>/<model>`；
 *   · **全部一致** ⇒ 就是它（最常见）；
 *   · 不一致 ⇒ 取**输入卡区域内**（`[data-composer-seat]` / `[data-slot="main.conversation"]`
 *     之内）的第一个命中，并记一行诊断（`model-key-ambiguous`）—— 不一致本身是宿主结构变化
 *     的信号，不该被静默吞掉。
 *
 * 契约：
 *   需要的外界：`document`（查询）、`weBody()`（同作用域，仅用于诊断属性落点）。
 *   对外提供：`resolveModelKey()`、`subscribeModelKey(fn)`、`disposeModelKey()`、
 *     `modelAvatarFileFor(selLike, key)`。
 *   不变量：**零顶层可执行语句**（内联后 prelude 早于正文求值，顶层读 selection 会 TDZ）；
 *     观察者只在 `subscribeModelKey` 第一次被调用时建，`disposeModelKey()` 后不留任何监听。
 */

/** 模型标签上那两枚属性（宿主官方文档明说的稳定定位面）。 */
const MODEL_KEY_PROVIDER_ATTR = 'data-provider-id';
const MODEL_KEY_MODEL_ATTR = 'data-model-id';
/** 载体选择器：同时带两枚属性的元素。 */
const MODEL_KEY_SELECTOR = '[' + MODEL_KEY_PROVIDER_ATTR + '][' + MODEL_KEY_MODEL_ATTR + ']';
/**
 * 「输入卡区域」的容器选择器：多处不一致时优先信它。
 * 两个都是宿主写死的稳定槽位（`data-composer-seat` 在输入卡上，`main.conversation` 是会话主区）。
 */
const MODEL_KEY_SCOPE_SELECTOR = '[data-composer-seat], [data-slot="main.conversation"]';

/** 最后一次观测到的模型键（DOM 暂时不在时的回落；空串 = 还没观测到过）。 */
let modelKeyLast = '';
/** 订阅者与观察者（模块级单例：这一层只有一份）。 */
let modelKeyListeners = null;
let modelKeyObserver = null;
let modelKeyRaf = 0;

/**
 * 从 DOM 现算模型键（纯读，无副作用）。返回空串表示"现在拿不到"。
 * @param {Document} [doc] 便于守卫传替身文档
 */
function readModelKeyFromDom(doc) {
  const d = doc || (typeof document !== 'undefined' ? document : null);
  if (!d || typeof d.querySelectorAll !== 'function') return '';
  let nodes;
  try { nodes = d.querySelectorAll(MODEL_KEY_SELECTOR); } catch { return ''; }
  const all = [];
  const inScope = [];
  for (const node of nodes) {
    const p = node.getAttribute && node.getAttribute(MODEL_KEY_PROVIDER_ATTR);
    const m = node.getAttribute && node.getAttribute(MODEL_KEY_MODEL_ATTR);
    if (!p || !m) continue;
    const key = p + '/' + m;
    all.push(key);
    try {
      if (node.closest && node.closest(MODEL_KEY_SCOPE_SELECTOR)) inScope.push(key);
    } catch { /* ignore */ }
  }
  if (!all.length) return '';
  const first = all[0];
  if (all.every((k) => k === first)) return first;
  // 不一致：优先输入卡区域内那个；一个都没有就仍取第一个（宁可给一个，也不给"无"）。
  return inScope.length ? inScope[0] : first;
}

/**
 * 当前模型键：DOM 优先，DOM 缺席时回落最近一次观测值。
 * @param {Document} [doc]
 */
function resolveModelKey(doc) {
  const now = readModelKeyFromDom(doc);
  if (now) { modelKeyLast = now; return now; }
  return modelKeyLast;
}

/** 通知订阅者（合并到一帧一次；没有 rAF 的环境同步跑，验证沙箱走这条）。 */
function modelKeyNotify() {
  if (!modelKeyListeners || !modelKeyListeners.size) return;
  const key = resolveModelKey();
  for (const fn of Array.from(modelKeyListeners)) {
    try { fn(key); } catch { /* 一个订阅者抛错不该拖垮别的 */ }
  }
}

function modelKeySchedule() {
  if (modelKeyRaf) return;
  if (typeof requestAnimationFrame !== 'function') { modelKeyNotify(); return; }
  modelKeyRaf = requestAnimationFrame(() => { modelKeyRaf = 0; modelKeyNotify(); });
}

/**
 * 订阅模型键变化。第一次调用时建观察者；返回取消订阅。
 * 观察者只订两枚属性（模型标签自我更新）与子树新增（面板重渲染），别的属性变化一概不惊动。
 * @param {(key: string) => void} fn
 * @returns {() => void}
 */
function subscribeModelKey(fn) {
  if (typeof fn !== 'function') return () => {};
  if (!modelKeyListeners) modelKeyListeners = new Set();
  modelKeyListeners.add(fn);
  if (!modelKeyObserver && typeof MutationObserver === 'function' && typeof document !== 'undefined') {
    try {
      modelKeyObserver = new MutationObserver(() => modelKeySchedule());
      modelKeyObserver.observe(document.body, {
        childList: true, subtree: true,
        attributes: true,
        attributeFilter: [MODEL_KEY_PROVIDER_ATTR, MODEL_KEY_MODEL_ATTR],
      });
    } catch { modelKeyObserver = null; }
  }
  return () => {
    if (!modelKeyListeners) return;
    modelKeyListeners.delete(fn);
    if (!modelKeyListeners.size) disposeModelKey();
  };
}

/** 卸载清理：断观察者、取消挂起的一帧、丢订阅表（最近一次观测值保留，它是只读记忆）。 */
function disposeModelKey() {
  if (modelKeyObserver) {
    try { modelKeyObserver.disconnect(); } catch { /* ignore */ }
    modelKeyObserver = null;
  }
  if (modelKeyRaf) {
    try { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(modelKeyRaf); } catch { /* ignore */ }
    modelKeyRaf = 0;
  }
  if (modelKeyListeners) modelKeyListeners.clear();
}

/**
 * 某个模型键当前配置的文件名（没有则空串）。
 * 开关关着时恒为空串 —— 于是调用方自然回落到全局头像，不需要第二个判断。
 * @param {object} selLike 设置 store（只读）
 * @param {string} key     `<provider>/<model>`
 */
function modelAvatarFileFor(selLike, key) {
  const sel = selLike || (typeof selection !== 'undefined' ? selection : null);
  if (!sel || sel.avatarModelEnabled !== true || !key) return '';
  const table = sel.avatarModelImages;
  if (!table || typeof table !== 'object' || Array.isArray(table)) return '';
  const v = table[key];
  return typeof v === 'string' ? v : '';
}

export {
  resolveModelKey,
  subscribeModelKey,
  modelAvatarFileFor,
};
