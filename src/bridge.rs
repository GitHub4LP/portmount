use crate::{App, Error};
use axum::{
    body::{Body, Bytes, to_bytes},
    extract::Request,
    http::{Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use base64::prelude::{BASE64_STANDARD as B64, Engine};
use futures_util::{
    SinkExt, StreamExt,
    stream::{self, SplitSink},
};
use hyper_util::{client::legacy::connect::HttpConnector, rt::TokioIo};
use std::{
    collections::HashMap,
    convert::Infallible,
    sync::{Arc, Mutex},
};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{
        Message,
        client::IntoClientRequest,
        handshake::server::create_response_with_body,
        protocol::{CloseFrame, Role},
    },
};
use tower_service::Service;

type Socket = WebSocketStream<tokio::net::TcpStream>;
type Writer = Arc<tokio::sync::Mutex<SplitSink<Socket, Message>>>;
type Key = (u16, String, String);
pub type Sessions = Mutex<HashMap<Key, Option<Writer>>>;
const BAD: Error = (StatusCode::BAD_REQUEST, "Invalid WebSocket request");
const FAILED: Error = (StatusCode::BAD_GATEWAY, "WebSocket unavailable");

pub async fn probe(mut req: Request) -> Result<Response, Error> {
    let reply = create_response_with_body(&req, Body::empty).map_err(|_| BAD)?;
    let upgrade = hyper::upgrade::on(&mut req);
    tokio::spawn(async move {
        if let Ok(socket) = upgrade.await {
            let mut ws =
                WebSocketStream::from_raw_socket(TokioIo::new(socket), Role::Server, None).await;
            let _ = ws.send(Message::text("ok")).await;
            let _ = ws.close(None).await;
        }
    });
    Ok(reply)
}

struct Session {
    app: App,
    key: Key,
}
impl Session {
    // Reserve before dialing so duplicate requests cannot open a second socket.
    fn reserve(app: App, key: Key) -> Result<Self, Error> {
        {
            let mut sessions = app.sockets.lock().unwrap();
            if sessions.contains_key(&key) {
                return Err((StatusCode::CONFLICT, "session exists"));
            }
            sessions.insert(key.clone(), None);
        }
        Ok(Self { app, key })
    }

    fn bind(&self, writer: SplitSink<Socket, Message>) {
        self.app.sockets.lock().unwrap().insert(
            self.key.clone(),
            Some(Arc::new(tokio::sync::Mutex::new(writer))),
        );
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        self.app.sockets.lock().unwrap().remove(&self.key);
    }
}

#[derive(serde::Deserialize)]
struct Close {
    code: Option<u16>,
    reason: String,
}

async fn close_frame(body: Body) -> Result<Message, Error> {
    let bytes = to_bytes(body, 1024).await.map_err(|_| BAD)?;
    if bytes.is_empty() {
        return Ok(Message::Close(None));
    }
    let Close { code, reason } = serde_json::from_slice(&bytes).map_err(|_| BAD)?;
    if code.is_none() && reason.is_empty() {
        return Ok(Message::Close(None));
    }
    let code = code.unwrap_or(1000);
    if !matches!(code, 1000 | 3000..=4999) || reason.len() > 123 {
        return Err(BAD);
    }
    Ok(Message::Close(Some(CloseFrame {
        code: code.into(),
        reason: reason.into(),
    })))
}

pub async fn handle(
    app: App,
    req: Request,
    port: u16,
    target: &str,
    scope: Option<&str>,
) -> Result<Response, Error> {
    let query = url::form_urlencoded::parse(req.uri().query().unwrap_or("").as_bytes())
        .into_owned()
        .collect::<HashMap<_, _>>();
    let param = |name: &str| query.get(name).map(String::as_str).unwrap_or("");
    let sid = param("sid");
    if sid.is_empty() {
        return Err(BAD);
    }
    let key = (port, scope.unwrap_or_default().to_owned(), sid.to_owned());
    if req.method() == Method::POST {
        let writer = app
            .sockets
            .lock()
            .unwrap()
            .get(&key)
            .and_then(Option::as_ref)
            .cloned()
            .ok_or((StatusCode::NOT_FOUND, "session not found"))?;
        let message = if param("action") == "close" {
            close_frame(req.into_body()).await?
        } else {
            let binary = req
                .headers()
                .get("content-type")
                .is_some_and(|s| s == "application/octet-stream");
            let data = to_bytes(req.into_body(), 64 * 1024 * 1024)
                .await
                .map_err(|_| BAD)?;
            if binary {
                Message::Binary(data)
            } else {
                Message::Text(data.try_into().map_err(|_| BAD)?)
            }
        };
        writer
            .lock()
            .await
            .send(message)
            .await
            .map_err(|_| FAILED)?;
        return Ok(StatusCode::OK.into_response());
    }
    if req.method() != Method::GET {
        return Err(BAD);
    }
    let mut request = format!("ws://localhost:{port}{target}")
        .into_client_request()
        .map_err(|_| BAD)?;
    if scope.is_some() {
        let h = request.headers_mut();
        if let Some(cookie) = req.headers().get(header::COOKIE) {
            h.insert(header::COOKIE, cookie.clone());
        }
        h.insert(
            header::ORIGIN,
            format!("http://localhost:{port}").parse().unwrap(),
        );
        h.insert(
            header::REFERER,
            format!("http://localhost:{port}/").parse().unwrap(),
        );
    }
    let protocols = param("subprotocols");
    if !protocols.is_empty() {
        let list = serde_json::from_str::<Vec<String>>(protocols)
            .or_else(|_| serde_json::from_str::<String>(protocols).map(|s| vec![s]))
            .map_err(|_| BAD)?;
        if !list.is_empty() {
            request.headers_mut().insert(
                "sec-websocket-protocol",
                list.join(", ").parse().map_err(|_| BAD)?,
            );
        }
    }
    let session = Session::reserve(app, key)?;
    // Match the HTTP connector's IPv4 and IPv6 selection.
    let mut connector = HttpConnector::new();
    connector.enforce_http(false);
    connector.set_nodelay(true);
    let tcp = connector
        .call(request.uri().clone())
        .await
        .map_err(|_| FAILED)?;
    let (socket, handshake) = tokio_tungstenite::client_async(request, tcp.into_inner())
        .await
        .map_err(|_| FAILED)?;
    let (writer, reader) = socket.split();
    session.bind(writer);
    // Dropping the response stream releases the session.
    let state = Some((reader, session));
    let stream = stream::unfold(state, |state| async move {
        let (mut reader, session) = state?;
        loop {
            let msg = reader.next().await;
            let (ev, next) = match msg {
                Some(Ok(m @ (Message::Text(_) | Message::Binary(_)))) => {
                    let kind = if m.is_text() { 1 } else { 2 };
                    (
                        serde_json::json!({"type":"message","msgType":kind,"data":B64.encode(m.into_data())}),
                        Some((reader, session)),
                    )
                }
                Some(Ok(Message::Close(frame))) => {
                    let (code, reason) = frame
                        .map(|f| (u16::from(f.code), f.reason.to_string()))
                        .unwrap_or((1005, String::new()));
                    (
                        serde_json::json!({"type":"close","code":code,"reason":reason}),
                        None,
                    )
                }
                Some(Ok(_)) => continue,
                _ => (serde_json::json!({"type":"close","code":1006}), None),
            };
            return Some((
                Ok::<_, Infallible>(Bytes::from(format!("data: {ev}\n\n"))),
                next,
            ));
        }
    });
    let protocol = handshake
        .headers()
        .get(header::SEC_WEBSOCKET_PROTOCOL)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let event = serde_json::json!({"type":"open","protocol":protocol});
    let open = stream::once(async move { Ok(Bytes::from(format!("data: {event}\n\n"))) });
    let content = if param("stream") == "1" {
        "application/octet-stream"
    } else {
        "text/event-stream"
    };
    let mut response = (
        [
            ("content-type", content),
            ("cache-control", "no-cache"),
            ("x-accel-buffering", "no"),
        ],
        Body::from_stream(open.chain(stream)),
    )
        .into_response();
    if scope.is_some() {
        for cookie in handshake.headers().get_all(header::SET_COOKIE) {
            response
                .headers_mut()
                .append(header::SET_COOKIE, cookie.clone());
        }
    }
    Ok(response)
}
