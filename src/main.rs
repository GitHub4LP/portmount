mod api;
mod assets;
mod bridge;
mod proxy;

use axum::{
    Json, Router,
    body::Body,
    http::StatusCode,
    routing::{any, get, post},
};
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::{TokioExecutor, TokioTimer},
};
use std::{
    io,
    sync::{Arc, LazyLock},
    time::Duration,
};

type Error = (StatusCode, &'static str);
type App = Arc<LazyLock<Service>>;

struct Service {
    http: Client<HttpConnector, Body>,
    first: proxy::startup::FirstVisits,
    sockets: bridge::Sessions,
}

fn proxy_service() -> Service {
    Service {
        // The pool stops its expiry task when the last idle connection is gone.
        http: Client::builder(TokioExecutor::new())
            .pool_timer(TokioTimer::new())
            .pool_idle_timeout(Duration::from_secs(30))
            .build_http(),
        first: Default::default(),
        sockets: Default::default(),
    }
}

fn router(port: u16, template: Option<String>) -> Router {
    let info = Json(serde_json::json!({ "port": port, "template": template }));
    let state: App = Arc::new(LazyLock::new(proxy_service));
    Router::new()
        .route(
            "/api/service-info",
            get(move || async move { ([("cache-control", "no-store")], info) }),
        )
        .route("/api/port/{port}", get(api::port))
        .route("/api/ports/batch", post(api::batch))
        .route("/api/test-encoding/{*path}", get(api::encoding))
        .route("/api/test-encoding/", get(api::encoding))
        .route("/api/ws-probe", get(bridge::probe))
        .route("/proxy/{*path}", any(proxy::handle))
        .fallback(assets::serve)
        .with_state(state)
}

const USAGE: &str = concat!(
    env!("CARGO_BIN_NAME"),
    " [--host 0.0.0.0] [--port 8080] [--template /ports/{{port}}/]\n",
    "  --template  Use a same-origin port template by default. The built-in proxy remains available."
);

struct Options {
    host: String,
    port: u16,
    template: Option<String>,
}

fn valid_template(input: &str) -> bool {
    if input.matches("{{port}}").count() != 1
        || input.contains(['?', '#', '\\'])
        || input.chars().any(char::is_control)
        || input.starts_with("//")
    {
        return false;
    }
    // The public origin is only known to the browser behind a gateway.
    let url = if input.starts_with('/') {
        url::Url::parse(&format!("https://example.invalid{input}"))
    } else {
        url::Url::parse(input)
    };
    url.is_ok_and(|url| {
        let path = url.path().to_ascii_lowercase();
        matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none()
            && !path.starts_with("//")
            && !path.contains("%2f")
            && !path.contains("%5c")
            && path.matches("%7b%7bport%7d%7d").count() == 1
    })
}

fn options(mut args: impl Iterator<Item = String>) -> io::Result<Option<Options>> {
    let mut host = String::from("0.0.0.0");
    let mut port = 8080;
    let mut template = None;
    let invalid = || io::Error::new(io::ErrorKind::InvalidInput, USAGE);
    while let Some(arg) = args.next() {
        if matches!(arg.as_str(), "-h" | "--help") {
            return Ok(None);
        }
        let (key, value) = match arg.split_once('=') {
            Some((key, value)) => (key, value.to_owned()),
            None => (arg.as_str(), args.next().ok_or_else(invalid)?),
        };
        match key {
            "--host" if !value.is_empty() && !value.starts_with('-') => host = value,
            "--port" | "-port" => port = value.parse().map_err(|_| invalid())?,
            "--template" if template.is_none() => {
                if !valid_template(&value) {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "Expected --template with one {{port}} in a same-origin path, e.g. /ports/{{port}}/",
                    ));
                }
                template = Some(value);
            }
            _ => return Err(invalid()),
        }
    }
    Ok(Some(Options {
        host,
        port,
        template,
    }))
}

#[tokio::main]
async fn main() -> io::Result<()> {
    let Some(opts) = options(std::env::args().skip(1))? else {
        println!("{USAGE}");
        return Ok(());
    };
    let listener = tokio::net::TcpListener::bind((opts.host.as_str(), opts.port)).await?;
    let addr = listener.local_addr()?;
    eprintln!("Listening on {addr}");
    axum::serve(listener, router(addr.port(), opts.template)).await
}

#[test]
fn listener_options() {
    let parse = |line: &str| {
        options(line.split_whitespace().map(String::from))
            .map(|opts| opts.map(|o| (o.host, o.port, o.template)))
    };
    assert_eq!(parse("").unwrap(), Some(("0.0.0.0".into(), 8080, None)));
    assert_eq!(
        parse("--host 127.0.0.1 --port=0 --template=/team/p-{{port}}/app/").unwrap(),
        Some(("127.0.0.1".into(), 0, Some("/team/p-{{port}}/app/".into())))
    );
    assert_eq!(
        parse("-port 9000 --host=::1").unwrap(),
        Some(("::1".into(), 9000, None))
    );
    assert_eq!(parse("--help").unwrap(), None);
    for input in [
        "--host",
        "--host=",
        "--port -1",
        "--port 65536",
        "--template",
        "--template=",
        "--template /ports/8080/",
        "--template /{{port}}/{{port}}/",
        "--template /{{port}}/../",
        "--template /{{port}}?query",
        "--template //other/{{port}}",
        "--template /%2F/{{port}}",
        "--template /a/{{port}} --template /b/{{port}}",
        "--unknown 8080",
    ] {
        assert!(parse(input).is_err(), "{input}");
    }
}
