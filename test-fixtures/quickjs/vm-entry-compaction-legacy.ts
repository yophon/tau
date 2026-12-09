// 老引擎的压缩器冒烟（P67）：polyfills 前置（内核热路径要 .at 等），再跑 vm-entry-compaction.ts。
import "./polyfills.ts";
import "./vm-entry-compaction.ts";
