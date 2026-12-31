use super::*;
use base64::prelude::{BASE64_URL_SAFE_NO_PAD as B64, Engine};
use serde_json::json;

fn request(path: &str) -> Request {
    axum::http::Request::builder()
        .uri(path)
        .header("host", "platform.test")
        .body(Body::empty())
        .unwrap()
}

#[test]
fn gateway_routes_preserve_escaped_paths_and_empty_queries() {
    for uri in [
        "/a%2Fb?x=%2f&x=2",
        "/path?",
        "//business/path?__pt_root=original",
    ] {
        let data = json!({"v":2,"scope":"/tools/proxy/8080/","entry":"/tools/proxy/8080","uri":uri,
            "depth":1,"slash":true,"navigate":false,"method":"PUT"});
        let path = format!("/proxy/8080/?__pt_root={}", B64.encode(data.to_string()));
        let route = Route::parse(&request(&path)).unwrap();
        assert_eq!(route.target, uri);
        assert_eq!(route.method, Some(Method::PUT));
    }
    let r = Route::parse(&request("/proxy/3000?u=%2Fdir%252Fx%3F&m=PATCH")).unwrap();
    assert_eq!(r.target, "/dir%2Fx?");
    assert_eq!(r.method, Some(Method::PATCH));
}

#[test]
fn business_queries_are_not_control_fields() {
    let data = json!({"v":2,"scope":"/gate/proxy/3000/","entry":"/gate/proxy/3000","uri":"/hidden",
        "depth":1,"slash":true,"navigate":false});
    for (name, value) in [
        ("uri", json!("https://other.test")),
        ("depth", json!(9)),
        ("entry", json!("/gate/proxy/4000")),
        ("scope", json!("//other/")),
        ("method", json!(null)),
        ("first", json!("")),
        ("extra", json!(false)),
    ] {
        let mut invalid = data.clone();
        invalid[name] = value;
        let target = format!("/?__pt_root={}", B64.encode(invalid.to_string()));
        let route = Route::parse(&request(&format!("/proxy/3000{target}"))).unwrap();
        assert_eq!(route.target, target, "{name}");
    }
}

#[test]
fn redirect_references_stay_inside_the_mount() {
    let path = "/proxy/3000/d%2Fir/page";
    let mut r = Route::parse(&request(path)).unwrap();
    for (value, want) in [
        ("../a%2Fb?x=%2F#", "/a%2Fb?x=%2F#"),
        ("?", "/d%2Fir/page?"),
        ("/%2e./login", "/login"),
        ("///outside.test", ""),
        ("//localhost:3000/page", "/page"),
        ("/a//b", "/a//b"),
        ("https://localhost:3000/b", ""),
        ("http://user@localhost:3000/b", ""),
        ("/bad%zz", ""),
    ] {
        let expected = (!want.is_empty()).then(|| format!("../../../proxy/3000{want}"));
        assert_eq!(r.location(value, path), expected, "{value}");
    }
}

#[test]
fn cookies_follow_owner_and_path() {
    let mut h = HeaderMap::new();
    for value in [
        "session=a; Path=/; HttpOnly",
        "session=b; Path=/account",
        "theme=c; Path=/accounts",
    ] {
        h.append(header::SET_COOKIE, value.parse().unwrap());
    }
    let scope = "/gate/proxy/3000/";
    cookies::store(&mut h, scope, "/account/profile", true);
    let mut items = vec!["platform=other"];
    for val in h.get_all(header::SET_COOKIE) {
        let v = val.to_str().unwrap();
        assert!(v.ends_with("; Path=/gate/proxy/3000"));
        items.push(v.split(';').next().unwrap());
    }
    let mut sent = HeaderMap::new();
    sent.insert(header::COOKIE, items.join("; ").parse().unwrap());
    assert_eq!(cookies::cold_scope(&sent, 3000), scope);
    let mut other = sent.clone();
    cookies::forward(
        &mut other,
        Some("/gate/proxy/4000/"),
        "/account/profile",
        4000,
    );
    assert!(!other.contains_key(header::COOKIE));
    cookies::forward(&mut sent, Some(scope), "/account/profile", 3000);
    assert_eq!(sent[header::COOKIE], "session=b; session=a");
}

#[test]
fn startup_only_handles_document_navigations() {
    let mut req = request("/proxy/8000/doc");
    let route = Route::parse(&req).unwrap();
    req.headers_mut()
        .insert(header::ACCEPT, HeaderValue::from_static("text/html"));
    for (mode, dest, expected) in [
        ("navigate", "document", true),
        ("navigate", "empty", true),
        ("navigate", "iframe", false),
        ("cors", "empty", false),
    ] {
        let h = req.headers_mut();
        h.insert("sec-fetch-mode", HeaderValue::from_static(mode));
        h.insert("sec-fetch-dest", HeaderValue::from_static(dest));
        assert_eq!(startup::cold(&req, &route), expected);
    }
}

#[tokio::test]
async fn initial_response_is_bound_to_one_client_and_consumed_once() {
    let visits = startup::FirstVisits::default();
    let mut req = request("/proxy/8000/doc");
    let route = Route::parse(&req).unwrap();
    let first = visits.hold(&req, &route, ("ok").into_response());
    let bytes = axum::body::to_bytes(first.into_body(), 4096).await.unwrap();
    let page = std::str::from_utf8(&bytes).unwrap();
    let proof = page
        .split_once("data-pt-first=\"")
        .unwrap()
        .1
        .split('"')
        .next()
        .unwrap();
    let mut bind = request("/proxy/8000/?__pt_start=bind");
    *bind.method_mut() = Method::POST;
    let client = "x-proxy-toolkit-visit-client";
    bind.headers_mut()
        .insert("x-proxy-toolkit-start", proof.parse().unwrap());
    bind.headers_mut().insert(client, "tab".parse().unwrap());
    let res = visits.control(&bind, &route).unwrap();
    assert_eq!(res.status(), 200);
    let id = axum::body::to_bytes(res.into_body(), 64).await.unwrap();
    req.headers_mut().insert(
        "x-proxy-toolkit-resume",
        HeaderValue::from_bytes(&id).unwrap(),
    );
    assert_eq!(visits.claim(&req, &route).unwrap_err().0, 410);
    req.headers_mut().insert(client, "tab".parse().unwrap());
    let got = visits.claim(&req, &route).unwrap().unwrap();
    assert_eq!(
        axum::body::to_bytes(got.into_body(), 64).await.unwrap(),
        "ok"
    );
    assert_eq!(visits.claim(&req, &route).unwrap_err().0, 410);
}

#[tokio::test]
async fn bridge_roundtrips_text_and_binary_and_removes_closed_session() {
    use crate::router;
    use futures_util::{SinkExt, StreamExt};
    use hyper_util::{client::legacy::Client, rt::TokioExecutor};
    use std::time::Duration;
    use tokio::net::TcpListener;
    let app = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream = app.local_addr().unwrap().port();
    let service = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = service.local_addr().unwrap().port();
    let host = tokio::spawn(async move { axum::serve(service, router(port, None)).await.unwrap() });
    let echo = tokio::spawn(async move {
        let (stream, _) = app.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        while let Some(Ok(msg)) = socket.next().await {
            if msg.is_close() {
                let _ = socket.flush().await;
                break;
            }
            socket.send(msg).await.unwrap();
        }
    });
    let client = Client::builder(TokioExecutor::new()).build_http::<Body>();
    let endpoint = format!("http://127.0.0.1:{port}/proxy/{upstream}?ws=1&sid=test");
    let post = |suffix: &str, mime: &str, data: &'static [u8]| {
        client.request(
            axum::http::Request::post(format!("{endpoint}{suffix}"))
                .header("content-type", mime)
                .body(Body::from(data))
                .unwrap(),
        )
    };
    tokio::time::timeout(Duration::from_secs(6), async {
        let res = client
            .get(format!("{endpoint}&u=%2Fchat").parse().unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), 200);
        let duplicate = client
            .get(format!("{endpoint}&u=%2Fchat").parse().unwrap())
            .await
            .unwrap();
        assert_eq!(duplicate.status(), 409);
        let mismatch = axum::http::Request::post(&endpoint)
            .header(
                "x-proxy-toolkit-bridge",
                format!("/other/proxy/{upstream}/"),
            )
            .body(Body::empty())
            .unwrap();
        assert_eq!(client.request(mismatch).await.unwrap().status(), 404);
        let mut body = Body::new(res.into_body()).into_data_stream();
        let mut received = String::new();
        for (mime, bytes, expected) in [
            ("text/plain", b"ok".as_slice(), "b2s="),
            ("application/octet-stream", b"\xff\x00".as_slice(), "/wA="),
        ] {
            assert_eq!(post("", mime, bytes).await.unwrap().status(), 200);
            while !received.contains(expected) {
                received
                    .push_str(std::str::from_utf8(&body.next().await.unwrap().unwrap()).unwrap())
            }
        }
        assert_eq!(
            post("&action=close", "text/plain", b"")
                .await
                .unwrap()
                .status(),
            200
        );
        while let Some(chunk) = body.next().await {
            received.push_str(std::str::from_utf8(&chunk.unwrap()).unwrap())
        }
        assert!(received.contains("\"type\":\"close\""));
        assert_eq!(post("", "text/plain", b"x").await.unwrap().status(), 404);
        echo.await.unwrap();
    })
    .await
    .unwrap();
    host.abort();
}
