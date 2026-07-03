/* ======================================================================
 *  Pikafish WASM Engine Worker — 常驻复用模式（不依赖 SAB）
 *
 *  设计目标：
 *    · 整个对局只创建一个 Worker，中途绝不新建 —— 一直复用。
 *    · 只实例化一次 WASM，只把 50MB NNUE 写入内存 FS 一次。
 *    · 不使用 SharedArrayBuffer / Atomics（本引擎为 WASM 单线程构建，
 *      搜索在 worker 线程同步执行，go movetime 到时自行结束）。
 *
 *  为什么"每次搜索重新进入 main()"：
 *    引擎是标准 UCI 程序：main() 里 while(getline(cin)) 循环读命令。
 *    在无 SAB / 无 ASYNCIFY 的前提下，无法让同步的 getline 在两次搜索
 *    之间"挂起等待"下一条异步命令。因此我们让每一批命令以 `quit` 收尾，
 *    使 main() 干净返回（注意：用 `quit` 而非 EOF，避免 std::cin 的
 *    eofbit 被置位而导致下次 getline 立即失败）。设置 noExitRuntime，
 *    ExitStatus 不会拆掉运行时，于是可以对同一个 wasm 实例反复 callMain。
 *
 *  相比"每次 new Worker"节省的开销：
 *    ✓ 不再创建 / 销毁 Worker
 *    ✓ 不再重新编译实例化 wasm（WebAssembly.instantiate）
 *    ✓ 不再重新 importScripts 解析 pikafish.js
 *    ✓ 不再重新把 NNUE 写入 FS（仅首次）
 *    （唯一保留的成本：每次搜索重建 Engine 时从内存 FS 解析一次 NNUE，
 *      这是无 SAB / 无 ASYNCIFY 下的固有限制，但已无任何网络与实例化开销。）
 *
 *  通信协议（Host → Engine）：
 *    { type:'init',   wasmBinary, engineJs, nnueData }   仅一次
 *    { type:'search', commands:[...], reqId }            每次搜索
 *
 *  通信协议（Engine → Host）：
 *    { type:'stdout', text }
 *    { type:'stderr', text }
 *    { type:'debug',  text }
 *    { type:'ready' }                       wasm 就绪（可以开始搜索）
 *    { type:'done',   code, reqId }         一批命令执行完毕
 *    { type:'error',  text, reqId }
 * ====================================================================== */

"use strict";

function postMsg(msg) {
  try { self.postMessage(msg); } catch (e) {}
}
function debug(text)  { postMsg({ type: 'debug',  text: String(text) }); }
function stdout(text) { postMsg({ type: 'stdout', text: String(text) }); }
function stderr(text) { postMsg({ type: 'stderr', text: String(text) }); }

/* ---------- 常驻状态 ---------- */
let engineReady   = false;   // wasm 实例是否已就绪
let currentStream = "";      // 本次 callMain 要喂给 stdin 的命令字节
let currentPos    = 0;       // 读取游标
let currentReqId  = -1;      // 当前正在执行的搜索请求 id（用于 done/error 回传）

/* stdin 读尽命令后的"安全尾巴"：永远吐出 quit，绝不返回 null。
 * 这样即使引擎多读了一次，也只会读到 `quit` 而干净退出，
 * 而不会因 read() 返回 0（EOF）置位 cin 的 eofbit 破坏后续复用。 */
const TAIL = "quit\n";
let tailPos = 0;

/* ---------- stdin：从命令流读取 ---------- */
function stdinByte() {
  if (currentPos < currentStream.length) {
    return currentStream.charCodeAt(currentPos++);
  }
  var c = TAIL.charCodeAt(tailPos++);
  if (tailPos >= TAIL.length) tailPos = 0;
  return c;
}

/* ---------- 执行一批 UCI 命令（重新进入 main()）---------- */
function runBatch(commands, reqId) {
  if (!engineReady) {
    postMsg({ type: 'error', text: '引擎尚未就绪', reqId: reqId });
    return;
  }
  currentReqId = reqId;
  // 命令流始终以 quit 收尾，保证 main() 干净返回（不触发 cin EOF）
  var cmds = Array.isArray(commands) ? commands.slice() : [];
  if (cmds[cmds.length - 1] !== 'quit') cmds.push('quit');
  currentStream = cmds.map(function (s) { return s + "\n"; }).join("");
  currentPos = 0;
  tailPos = 0;

  var exitCode = 0;
  try {
    if (typeof callMain === 'function') {
      callMain([]);
    } else if (self.Module && typeof self.Module.callMain === 'function') {
      self.Module.callMain([]);
    } else if (typeof _main === 'function') {
      _main(0, 0);
    } else {
      postMsg({ type: 'error', text: '无法找到 callMain / _main 函数', reqId: reqId });
      return;
    }
  } catch (e) {
    // ExitStatus 是 Emscripten 正常退出方式（quit 触发），非错误
    if (e && (e.name === 'ExitStatus' ||
              (e.message && e.message.indexOf('ExitStatus') >= 0))) {
      exitCode = (typeof e.status === 'number') ? e.status : 0;
    } else {
      postMsg({ type: 'error', text: 'callMain 异常: ' + (e && e.message), reqId: reqId });
      return;
    }
  }
  postMsg({ type: 'done', code: exitCode, reqId: reqId });
}

/* ---------- 初始化 wasm（仅一次）---------- */
function initEngine(wasmBinary, engineJs, nnueData) {
  try {
    self.Module = {
      noInitialRun: true,   // 不在加载时自动跑 main，改由 search 触发
      noExitRuntime: true,  // exit(0) 不拆运行时，允许反复 callMain
      arguments: [],
      wasmBinary: wasmBinary,
      print:    function (line) { stdout(line); },
      printErr: function (line) { stderr(line); },
    };

    // 把 NNUE 权重写入内存虚拟文件系统（仅首次，之后常驻）
    if (nnueData) {
      self.Module["preRun"] = [function () {
        FS.writeFile('/pikafish.nnue', new Uint8Array(nnueData));
        debug("NNUE 权重已写入内存 FS (" +
              (nnueData.byteLength / 1024 / 1024).toFixed(2) + " MB)");
      }];
    }

    // 接管 WASM 实例化：用主线程传入的 wasmBinary，避免 worker 内相对路径 fetch
    self.Module["instantiateWasm"] = function (info, receiveInstance) {
      WebAssembly.instantiate(wasmBinary, info).then(function (output) {
        receiveInstance(output.instance, output.module);
      }).catch(function (err) {
        postMsg({ type: 'error', text: "WASM instantiate 失败: " + err.message });
      });
      return {};
    };

    self.Module["stdin"]  = stdinByte;
    self.Module["stdout"] = null;
    self.Module["stderr"] = null;

    self.Module["onRuntimeInitialized"] = function () {
      // 因 noInitialRun=true，引擎不会自动跑 main —— 此处仅标记就绪
      engineReady = true;
      debug("运行时已初始化，引擎常驻就绪");
      postMsg({ type: 'ready' });
    };

    self.Module["onAbort"] = function (what) {
      engineReady = false;
      debug("onAbort: " + what);
      postMsg({ type: 'error', text: "onAbort: " + String(what), reqId: currentReqId });
    };

    // 加载引擎 JS（内部会 createWasm().then(run)，run 中因 noInitialRun 跳过 main）
    var jsBlob = new Blob([engineJs], { type: "application/javascript" });
    var jsUrl = URL.createObjectURL(jsBlob);
    importScripts(jsUrl);
    URL.revokeObjectURL(jsUrl);
    debug("pikafish.js 已加载，等待 WASM 实例化…");
  } catch (e) {
    postMsg({ type: 'error', text: "引擎初始化失败: " + e.message });
  }
}

/* ---------- 消息接收 ---------- */
self.onmessage = function (ev) {
  var m = ev.data;
  if (!m || !m.type) return;

  switch (m.type) {
    case 'init':
      if (engineReady) { postMsg({ type: 'ready' }); return; }
      initEngine(m.wasmBinary, m.engineJs, m.nnueData);
      break;

    case 'search':
      runBatch(m.commands, (typeof m.reqId === 'number') ? m.reqId : -1);
      break;
  }
};

debug("pikafish-worker.js（常驻复用模式）已加载");
