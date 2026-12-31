mod api;
mod assets;
mod bridge;
mod proxy;

use axum::{
    Router,
    body::Body,
    http::StatusCode,
    routing::{any, get, post},
};
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::TokioExecutor,
};
use std::{io, sync::Arc};

type Error = (StatusCode, &'static str);
type App = Arc<Service>;

struct Service {
    port: u16,
    http: Client<HttpConnector, Body>,
    first: proxy::startup::FirstVisits,
    sockets: bridge::Sessions,
}

fn router(port: u16) -> Router {
    let state = Arc::new(Service {
        port,
        http: Client::builder(TokioExecutor::new()).build_http(),
        first: Default::default(),
        sockets: Default::default(),
    });
    Router::new()
        .route("/api/service-info", get(api::info))
        .route("/api/port/{port}", get(api::port))
        .route("/api/ports/batch", post(api::batch))
        .route("/api/test-encoding/{*path}", get(api::encoding))
        .route("/api/test-encoding/", get(api::encoding))
        .route("/api/ws-probe", get(bridge::probe))
        .route("/proxy/{*path}", any(proxy::handle))
        .fallback(assets::serve)
        .with_state(state)
}

const USAGE: &str = concat!(env!("CARGO_BIN_NAME"), " [--host 0.0.0.0] [--port 8080]");

fn listen_address(mut args: impl Iterator<Item = String>) -> io::Result<Option<(String, u16)>> {
    let mut host = String::from("0.0.0.0");
    let mut port = 8080;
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
            _ => return Err(invalid()),
        }
    }
    Ok(Some((host, port)))
}

#[tokio::main]
async fn main() -> io::Result<()> {
    let Some(address) = listen_address(std::env::args().skip(1))? else {
        println!("{USAGE}");
        return Ok(());
    };
    let listener = tokio::net::TcpListener::bind(address).await?;
    let addr = listener.local_addr()?;
    eprintln!("Listening on {addr}");
    axum::serve(listener, router(addr.port())).await
}

#[test]
fn listener_options() {
    let parse = |line: &str| listen_address(line.split_whitespace().map(String::from));
    assert_eq!(parse("").unwrap(), Some(("0.0.0.0".into(), 8080)));
    assert_eq!(
        parse("--host 127.0.0.1 --port=0").unwrap(),
        Some(("127.0.0.1".into(), 0))
    );
    assert_eq!(
        parse("-port 9000 --host=::1").unwrap(),
        Some(("::1".into(), 9000))
    );
    assert_eq!(parse("--help").unwrap(), None);
    for input in [
        "--host",
        "--host=",
        "--port -1",
        "--port 65536",
        "--unknown 8080",
    ] {
        assert!(parse(input).is_err(), "{input}");
    }
}
