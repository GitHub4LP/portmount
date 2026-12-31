# PortMount

让依赖根路径的 Web 应用在端口子路径下运行。可复用平台已有的端口地址，也可使用内置反向代理。应用无需修改，访客无需安装扩展。

## 启动

管理页和 WebAssembly 改写器已内嵌。使用内置代理时，在应用所在的机器上启动。

```sh
./portmount --host 127.0.0.1 --port 8080
```

平台已有同源端口地址时，用启动参数指定模板。路径中须有一个 `{{port}}`，不能带查询或片段。

```sh
./portmount --host 127.0.0.1 --port 8080 --template '/workspace/ports/{{port}}/'
```

Windows 下使用 `portmount.exe`。省略参数时监听 `0.0.0.0:8080`。若网关位于其他机器，请指定网关可达的监听地址。

> 指定模板后仍可按需访问内置代理。服务没有内置鉴权，访问者可请求本机其他端口。请在网关验证身份并限制对服务端口的直连访问。同一源下只部署互相信任的应用。

## 访问应用

在本机打开 `http://localhost:8080/`，或打开网关分配的 HTTPS 地址。若入口为 `https://example.com/tools/`，网关应剥离 `/tools/` 前缀并保留查询参数。

点击 **Forward a Port**，输入端口并回车。在 **Proxy Mode** 选择模式，点击 **Forwarded Address** 打开应用。

- 未传模板时，端口 `8188` 使用内置地址 `/tools/proxy/8188/`。
- 使用上例模板时，应用直接走 `/workspace/ports/8188/`。需要兼容模式时，首次访问前在管理页启用。点击 **Try built-in proxy** 可试用内置代理，点击 **Back to platform** 返回。

| 模式 | 适用情况 |
| --- | --- |
| None | 应用支持子路径，直接转发 |
| Subpath | 只需调整请求路径和页面导航 |
| Tunnel（仅内置） | 网关会额外解码路径或限制请求方法 |
| Hybrid（仅内置） | 仅在请求方法或编码斜杠受影响时使用隧道 |
| Root path (experimental) | 应用依赖 `/`，需适配脚本、样式和地址读写 |

管理页新增端口默认选用 **None**。直接打开未配置的内置应用链接时，浏览器会尝试 **Root path (experimental)**。除 **None** 外，各模式均依赖 [Service Worker](https://developer.mozilla.org/zh-CN/docs/Web/API/Service_Worker_API)，需使用 HTTPS 或 localhost。

网关应支持 WebSocket 升级。内置入口探测到升级失败时，除 **None** 外的模式可通过 [HTTP 桥接](DESIGN.md#websocket)处理部分同源连接，要求网关允许 POST、自定义请求头和无缓冲的流式响应。

## 从源码构建

需要稳定版 Rust、Node.js 24 或更高版本、npm，以及与 [Cargo.lock](Cargo.lock) 中 `wasm-bindgen` 同版本的 [wasm-bindgen-cli](https://wasm-bindgen.github.io/wasm-bindgen/reference/cli.html)。

```sh
rustup target add wasm32-unknown-unknown
npm ci
npm run build
```

默认输出目录为 `target/release/`。

## 致谢

根路径兼容层借鉴了 [Scramjet](https://github.com/MercuryWorkshop/scramjet) 的设计，内容改写器与页面运行时共用 URL 映射规则。

[工作原理与兼容范围](DESIGN.md) · [开发和测试](DESIGN.md#开发和测试) · [MIT 许可证](LICENSE)
