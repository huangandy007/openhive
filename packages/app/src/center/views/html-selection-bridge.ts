/**
 * `看板.html`（`sandbox="allow-scripts"` 的 iframe）里选中文字 → 拖到右栏输入框的**桥**。
 *
 * ## 为什么不能只靠原生拖拽
 *
 * 真栈实测（2026-12-01，同一段选中文字、同一次鼠标拖拽）：
 * - 把桥整段摘掉：iframe 内 `dragstart` 照常触发，但父文档收不到**任何**拖拽事件（连
 *   `dragenter` 都没有）——右栏 `session-panel.tsx` 那条 `onDrop` 根本等不到事件；
 * - 保留桥且 `preventDefault()` **生效**（`defaultPrevented: true`）：松手的 `mouseup` 被派发给
 *   **按下点所在的 iframe 文档**（隐式鼠标捕获）——父文档收不到 `mouseup`、也收不到 `drop` /
 *   `dragend`。遮罩滞留在屏幕上，文字要等下一次点击（那次落在父文档）才进去。**用户报的
 *   「松手出现 +、要再点一下」就是这条**（`+` 是遮罩在输入框上的 `cursor: copy`）；
 * - 保留桥但去掉 `preventDefault()`（模拟取消不生效的环境）：父文档收到 `dragover` / `drop`
 *   （`dataTransfer` 里也有 `text/plain`），但松手**不发 `mouseup`**——被 `drop` 代替。
 *
 * 所以松手有三条来源都要接：① iframe 内 `mouseup`（桥把坐标发上来，换算后判落点）；
 * ② 父文档 `mouseup`；③ 原生拖拽没被取消时的 `drop`。它们互斥或幂等，只发送一次。
 *
 * ## 桥怎么走
 *
 * 1. 预览的 `srcdoc` 末尾**只追加**一段受信任脚本（正文一字不改；源码视图仍显示原文）；
 * 2. 脚本在 `dragstart` 时判断：选区非空、且起拖目标落在选区内 ⇒ `preventDefault()` 取消原生
 *    拖拽、把选区文字 `postMessage` 给父文档。页面自己的卡片拖拽（目标不在选区内）不受影响；
 * 3. 起拖之后 iframe 收到的 `mouseup`（真实环境里父文档收不到的那一只）⇒ 把 iframe 内坐标
 *    `postMessage` 给父文档；`dragend` / `blur` 则清掉起拖标记（取消不生效的环境走 `drop`，
 *    不该再补发坐标）；
 * 4. 父文档（`html-view.tsx`）收到消息后弹一层全屏遮罩，把 iframe 坐标换算成父文档坐标后，
 *    与自己的 `mouseup`、遮罩上的 `drop` 一起按几何判是否落在输入框，落在 ⇒ 走既有
 *    `center/ask-ai.ts` 的 `发到会话`。
 *
 * ## 安全
 *
 * 脚本跑在 iframe 自己的沙箱里，只读自己的选区、只往父文档发一条带标记的消息；不扩权。
 * 父文档只认 `event.source === 本 iframe 的 contentWindow`，载荷只当**纯文本**交给既有收件口
 * （不会当 HTML 解析）。
 */

/** 桥消息的标记：父文档只认这一种，别的 message 一概不理。 */
export const 桥接消息标记 = "html-selection-drag"

/**
 * 追加进预览文档的脚本。
 *
 * 末尾的 `</script>` 是本段脚本在**产物 HTML** 里的结束标签：脚本正文（JS）里不再出现
 * `</script` 序列，所以 HTML 解析器只会在这一处收尾，不需要写 `<\/script>` 那种转义
 * （那是把 JS 直接内联进 HTML 文件时才需要的写法；本文件是 TS 字符串，不是 HTML）。
 *
 * `targetOrigin` 只能写 `"*"`：沙箱文档是 opaque origin，没有可命名的来源可填。收端靠
 * `event.source` 认亲，不靠 origin。
 */
export const 桥接脚本 = `<script>
(function () {
  var 拖动中 = false;
  document.addEventListener("dragstart", function (事件) {
    var 选 = window.getSelection();
    var 文 = 选 ? 选.toString() : "";
    if (!文 || !文.trim()) return;
    if (选.rangeCount && 事件.target && !选.getRangeAt(0).intersectsNode(事件.target)) return;
    事件.preventDefault();
    拖动中 = true;
    parent.postMessage({ __openhive: ${JSON.stringify(桥接消息标记)}, text: 文 }, "*");
  }, true);
  document.addEventListener("mousemove", function (事件) {
    if (!拖动中) return;
    parent.postMessage({ __openhive: ${JSON.stringify(桥接消息标记)}, hover: { x: 事件.clientX, y: 事件.clientY } }, "*");
  }, true);
  document.addEventListener("mouseup", function (事件) {
    if (!拖动中) return;
    拖动中 = false;
    parent.postMessage({ __openhive: ${JSON.stringify(桥接消息标记)}, release: { x: 事件.clientX, y: 事件.clientY } }, "*");
  }, true);
  document.addEventListener("dragend", function () {
    拖动中 = false;
  }, true);
  window.addEventListener("blur", function () {
    拖动中 = false;
  });
})();
</script>`

/**
 * 预览用的 `srcdoc`：原文原样在前，**只**追加桥脚本。
 *
 * 与源码视图分开用：编辑器仍拿 `正文()`（原文），桥只进预览。
 */
export function 追加桥接脚本(html: string): string {
  return html + "\n" + 桥接脚本
}

/**
 * 认一条桥消息。`undefined` = 不是我们的（标记不对 / 形状不对 / 空白文字）。
 *
 * 空白文字与 `拖入正文` 同一条口径：拖一片空白进输入框只会让光标跳一下，什么都不该发生。
 */
export function 解析桥接消息(data: unknown): string | undefined {
  if (data === null || typeof data !== "object") return undefined
  const 包 = data as { __openhive?: unknown; text?: unknown }
  if (包.__openhive !== 桥接消息标记) return undefined
  if (typeof 包.text !== "string" || 包.text.trim() === "") return undefined
  return 包.text
}

/** iframe 内的松手坐标（相对 iframe 视口，CSS px）。 */
export interface 松手坐标 {
  x: number
  y: number
}

/** 认一个坐标载荷。`undefined` = 形状不对 / 不是有限数（拿 NaN 算落点只会安静地判成「框外」）。 */
function 解析坐标(值: unknown): 松手坐标 | undefined {
  if (值 === null || typeof 值 !== "object") return undefined
  const 点 = 值 as { x?: unknown; y?: unknown }
  if (typeof 点.x !== "number" || typeof 点.y !== "number") return undefined
  if (!Number.isFinite(点.x) || !Number.isFinite(点.y)) return undefined
  return { x: 点.x, y: 点.y }
}

/**
 * 认一条**松手**消息（桥在 iframe 内发上来的松手坐标）。
 *
 * 为什么需要它：2026-12-01 真栈真实 OS 输入实测——`dragstart` 的 `preventDefault()` 生效时，
 * 松手的 `mouseup` 仍被浏览器派发给**按下点所在的 iframe 文档**（隐式鼠标捕获），父文档收不到
 * 它。桥把坐标发上来，父文档换算后判落点，才不用等下一次点击。
 */
export function 解析松手消息(data: unknown): 松手坐标 | undefined {
  if (data === null || typeof data !== "object") return undefined
  const 包 = data as { __openhive?: unknown; release?: unknown }
  if (包.__openhive !== 桥接消息标记) return undefined
  return 解析坐标(包.release)
}

/**
 * 认一条**悬停**消息（桥在 iframe 内转发的指针位置）。
 *
 * 为什么需要它：真实 OS 拖拽期间父文档几乎收不到 `mousemove`（2026-12-01 实测：整段拖拽只零星
 * 到几条），而 iframe 稳定收到（约 50ms 一条）。指针进没进右栏输入框、要不要亮高亮，都靠它。
 */
export function 解析悬停消息(data: unknown): 松手坐标 | undefined {
  if (data === null || typeof data !== "object") return undefined
  const 包 = data as { __openhive?: unknown; hover?: unknown }
  if (包.__openhive !== 桥接消息标记) return undefined
  return 解析坐标(包.hover)
}

/** 点是否落在**看得见**的矩形里。宽或高为 0 的（`display:none` 的重复挂载）不算。 */
function 点在矩形内(
  x: number,
  y: number,
  矩形: Pick<DOMRect, "left" | "right" | "top" | "bottom" | "width" | "height">,
): boolean {
  if (矩形.width <= 0 || 矩形.height <= 0) return false
  return x >= 矩形.left && x <= 矩形.right && y >= 矩形.top && y <= 矩形.bottom
}

/**
 * 指针下的右栏会话表单（`[data-component="prompt-input-v2"]`），没有 ⇒ `undefined`。
 *
 * 为什么看表单而不是编辑器：原生 drop 挂在表单上（`session-panel.tsx` 的注释），拖到
 * 附件行 / 按钮那一带也算「落在输入框里」——桥要与原生那条**同一条判据**。
 *
 * 为什么要判可见矩形：Vite dev 下 `SessionPanel` 会挂两次，DOM 只留一份可见的；隐藏那份
 * 矩形为 0，不能把落点算给它。
 */
export function 匹配输入框(x: number, y: number): HTMLElement | undefined {
  const 全部 = Array.from(document.querySelectorAll<HTMLElement>('[data-component="prompt-input-v2"]'))
  for (const 框 of 全部) {
    if (点在矩形内(x, y, 框.getBoundingClientRect())) return 框
  }
  return undefined
}

/** 松手点 / 指针位置是否落在右栏会话表单上。 */
export function 落在输入框(x: number, y: number): boolean {
  return 匹配输入框(x, y) !== undefined
}
