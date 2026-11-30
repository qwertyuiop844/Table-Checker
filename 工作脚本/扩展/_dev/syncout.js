/**
 * syncout.js —— 让 node 的输出立刻落盘
 *
 * Windows 上 process.stdout 被重定向到文件/管道时是异步写的。
 * 脚本如果中途挂住（Promise 永远不 resolve，事件循环空了进程就退出）
 * 或者显式 process.exit()，还没写完的日志会整段丢掉——
 * 表现是"跑完了但一个字都没有"，很容易被误读成"跑得很干净"。
 *
 * 用法：node -r ./syncout.js xxx.js
 */

"use strict";

for (const s of [process.stdout, process.stderr]) {
  try {
    if (s && s._handle && typeof s._handle.setBlocking === "function") s._handle.setBlocking(true);
  } catch (_) {
    /* 平台不支持就算了，不影响脚本本身 */
  }
}
