use axum::{
    http::{HeaderMap, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};

macro_rules! asset {
    ($path:literal) => {
        include_bytes!(concat!("../build/web/", $path)).as_slice()
    };
}
pub const CLIENT: &[u8] = asset!("sw_client.js");
const JS: &str = "application/javascript; charset=utf-8";

pub fn script(body: &'static [u8]) -> Response {
    (
        [
            (header::CONTENT_TYPE, JS),
            (header::CACHE_CONTROL, "no-cache"),
            (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
        ],
        body,
    )
        .into_response()
}

pub async fn serve(uri: Uri, headers: HeaderMap) -> Response {
    let (mime, bytes) = match uri.path() {
        "/sw_client.js" => return script(CLIENT),
        "/navigation_interceptor.js" => return script(asset!("navigation_interceptor.js")),
        "/unified_service_worker.js" => {
            return (
                [
                    ("content-type", "application/javascript"),
                    ("cache-control", "no-store"),
                    ("service-worker-allowed", "/"),
                ],
                asset!("unified_service_worker.js"),
            )
                .into_response();
        }
        "/compat/compiler.js" => (JS, asset!("compat/compiler.js")),
        "/compat/rewriter.js" => (JS, asset!("compat/rewriter.js")),
        "/compat/rewriter.wasm" => {
            let brotli = headers
                .get(header::ACCEPT_ENCODING)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|s| s.split(',').any(|v| v.trim().eq_ignore_ascii_case("br")));
            let data = if brotli {
                asset!("compat/rewriter.wasm.br")
            } else {
                asset!("compat/rewriter.wasm")
            };
            let mut response = (
                [
                    ("content-type", "application/wasm"),
                    ("vary", "Accept-Encoding"),
                    ("cache-control", "no-cache"),
                ],
                data,
            )
                .into_response();
            if brotli {
                response
                    .headers_mut()
                    .insert(header::CONTENT_ENCODING, "br".parse().unwrap());
            }
            return response;
        }
        "/compat/runtime.js" => (JS, asset!("compat/runtime.js")),
        "/compat/runtime.mjs" => (JS, asset!("compat/runtime.mjs")),
        "/static/app.js" => (JS, asset!("static/app.js")),
        "/static/style.css" => ("text/css; charset=utf-8", asset!("static/style.css")),
        "/static/" | "/static/index.html" => {
            ("text/html; charset=utf-8", asset!("static/index.html"))
        }
        name if name.starts_with("/compat/") || name.starts_with("/static/") => {
            return StatusCode::NOT_FOUND.into_response();
        }
        _ => ("text/html; charset=utf-8", asset!("static/index.html")),
    };
    (
        [
            (header::CONTENT_TYPE, mime),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        bytes,
    )
        .into_response()
}
