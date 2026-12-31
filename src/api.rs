use crate::App;
use axum::{
    Json,
    extract::{Path, State},
    http::{StatusCode, Uri},
};
use futures_util::{StreamExt, stream};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{net::TcpStream, time::timeout};

pub async fn info(State(app): State<App>) -> Json<Value> {
    Json(json!({"port":app.port}))
}
pub async fn encoding(uri: Uri) -> Json<Value> {
    Json(json!({"path":uri.path().strip_prefix("/api/test-encoding/").unwrap_or_default()}))
}

async fn port_info(port: u16) -> Value {
    let listening = matches!(
        timeout(
            Duration::from_secs(1),
            TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port))
        )
        .await,
        Ok(Ok(_))
    );
    json!({"port":port,"is_listening":listening,"process_name":null,"process_pid":null,"process_cmdline":null,"proxy_url":""})
}

pub async fn port(Path(value): Path<String>) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let port = value
        .parse::<u16>()
        .ok()
        .filter(|p| *p != 0)
        .ok_or_else(|| {
            (
                StatusCode::BAD_REQUEST,
                Json(json!({"error":"invalid port"})),
            )
        })?;
    Ok(Json(port_info(port).await))
}
#[derive(Deserialize)]
pub struct Batch {
    ports: Vec<i64>,
}
pub async fn batch(body: axum::body::Bytes) -> Result<Json<Vec<Value>>, (StatusCode, Json<Value>)> {
    let batch: Batch = serde_json::from_slice(&body).map_err(|_| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"invalid body"})),
        )
    })?;
    let ports = batch
        .ports
        .into_iter()
        .filter_map(|p| u16::try_from(p).ok())
        .filter(|p| *p != 0);
    Ok(Json(
        stream::iter(ports)
            .map(port_info)
            .buffered(32)
            .collect()
            .await,
    ))
}
