// 老引擎版（P94）：polyfills 前置（内核热路径要 .at 等），再跑 vm-entry-mini.ts。
import "../quickjs/polyfills.ts";
import "./vm-entry-mini.ts";
