# 工作原理与兼容范围

## 请求路径

应用模板决定挂载目录，兼容层按目录映射地址。例如，平台模板 `/ports/{{port}}/` 将端口 `8188` 的 `/api` 映射到 `/ports/8188/api`，与 PortMount 的入口无关。平台直接处理应用请求、Cookie 和 WebSocket。应用返回 `Location: /login` 时，平台需将它改到应用目录，否则浏览器会跳到站点根目录下的 `/login`。

[页面客户端](web/sw_client.ts)只在应用目录注册 [Service Worker](web/worker/)，保留站点根目录、管理页和其他应用的注册。端口列表和模式按入口类型和模板分别保存。即使路径相同，平台也不继承内置配置，此时管理页只显示平台入口。

## 内置代理

内置模板在管理页入口后追加 `proxy/{{port}}/`，由 Rust 服务转发到本机对应端口。仅内置入口探测网关编码、WebSocket 和本机端口状态。

代理与管理页共用监听端口。首次代理请求才初始化 HTTP 客户端和会话表。连接池定期回收空闲超过 30 秒的上游 HTTP 连接，保留活动请求和 WebSocket。代理路由始终可用。

- 直接打开内置应用链接时，服务端暂存该次导航的上游 HTML 响应。浏览器完成初始化后领取同一份响应，避免重复请求。附件和重定向交由浏览器处理。
- 普通请求通过路径指定端口。隧道将原始路径和查询放入参数 `u`，必要时以 POST 携带原方法 `m`。[路由](src/proxy/route.rs)还原请求，保留路径编码和查询顺序。
- 根路径模式按应用和原始路径处理 [Cookie](src/proxy/cookies.rs)。同一源下的应用仍共享存储和广播频道。服务端会改写 `Origin` 和 `Referer`，上游不能据此识别访问者。

## 根路径兼容

[页面运行时](web/compat/runtime/)和 Service Worker 共用[地址映射](web/compat/address.ts)。前者处理 DOM、导航及动态请求，后者转发请求并改写 HTML、JavaScript 和 CSS。模块入口、预加载与导入共用应用地址，相对依赖以重定向后的响应地址为基准。

[脚本编译器](web/worker/compiler.ts)优先用 [Rust 编写的 WASM 改写器](rewriter/src/)处理外部脚本。它通过 [Oxc](https://oxc.rs/) 分析语法和作用域，按源码字节位置写入修改。遇到未支持的语法或 WebAssembly 不可用时，整份脚本交给 [JavaScript 改写器](web/compat/rewrite/)。内联脚本和页面动态代码也使用后者。

两种改写器都在函数内用注释保存[还原源码所需的片段](web/compat/rewrite/function-source.js)，复用未改动的函数签名和函数体开头。嵌套函数分段保存。页面通过 `Function.prototype.toString()` 生成 Blob Worker 时可取得原始代码。

每次请求独立检查访问权限和完整性。只有源码和编译条件均相同时才复用改写结果，排除 `no-store` 和带完整性摘要的请求。

### 兼容边界

- 根路径模式按 BOM、响应头及 HTML 或 CSS 内的编码声明解码，改写后统一输出 UTF-8。未声明编码的页面默认使用 UTF-8。同一地址同时用作带 `crossorigin` 的经典脚本和模块时，浏览器请求可能无法区分两者的编码要求。
- 带[完整性摘要](https://www.w3.org/TR/SRI/)的脚本和样式保留原始字节，由浏览器校验。[CSP](https://www.w3.org/TR/CSP3/) 未限制基址或明确允许 `'self'` 时，可按应用地址注册原始导入映射。若策略同时限制脚本并设置 `base-uri 'none'`，受保护模块的动态导入可能因相对摘要键而在首跳中止。使用根路径摘要键（如 `/sri/first.mjs`）可避免该差异。
- 平台模板下，带完整性摘要的模块重定向后，若 CSP 限制导入映射，识别相对依赖需浏览器提供来源地址。混用相对路径和根路径导入同一依赖可能产生两个模块实例。
- 未改写的代码、Worker 中的 `location` 和 `import.meta.url` 可能暴露实际挂载路径。
- 直接嵌入的同源 `about:blank` 和 `srcdoc` iframe 支持链接地址读取、Fetch 和 XHR。`srcdoc` 内的脚本和样式保留原文。跨源或带 `sandbox` 的子文档不做这项适配。
- 同源 Worker 和 SharedWorker 支持根路径、相对路径和动态导入。Blob Worker 的请求由 Service Worker 转发。`data:` Worker 导入应用模块需使用绝对 URL，目标须允许跨源访问。

## WebSocket

内置入口通过 `/api/ws-probe` 探测网关能否升级连接。探测失败时，[HTTP 桥接](web/websocket.ts)通过事件流接收消息、按顺序逐条 POST 发送消息。[服务端](src/bridge.rs)与应用之间仍使用 WebSocket。业务握手失败后不会换通道重试。

桥接只适用于页面创建的同源连接。根路径模式按原始路径处理 Cookie，基础模式的桥接不携带应用 Cookie。跨源连接和 Worker 内的连接依赖原生升级。若响应头包含 `connect-src` 或 `default-src` 策略，或文档包含 CSP 元标签，页面也保留原生连接。

## 开发和测试

按[构建要求](README.md#从源码构建)安装依赖。`npm test` 生成 WASM 绑定，分别检查页面和 Worker 的 TypeScript 类型，构建服务端嵌入的 `build/web/` 并运行前端测试。

```sh
npm test
cargo fmt --all --check
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo clippy -p portmount-rewriter --target wasm32-unknown-unknown --locked -- -D warnings
```

运行 `npx playwright install chromium` 或将 `CHROMIUM_EXECUTABLE_PATH` 指向本机 Edge，再运行 `npm run test:browser`。浏览器用例在本机启动应用、网关和代理。

- `PORTMOUNT_BINARY` 指定待测可执行文件，省略时从源码构建。
- `COMPAT_FRAMEWORK_BUNDLE` 指定未配置 `basename` 的 React Router ESM 测试包，省略时跳过对应场景。
