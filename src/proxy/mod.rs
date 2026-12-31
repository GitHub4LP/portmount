mod cookies;
mod route;
pub(crate) mod startup;
#[cfg(test)]
mod tests;

use crate::{App, Error};
use axum::{
    body::Body,
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use hyper_util::rt::TokioIo;
use route::Route;

const NAV: &str = "x-proxy-toolkit-navigation";
const DOC: &str = "x-proxy-toolkit-document";
const REDIRECT: &str = "x-proxy-toolkit-redirect";
const BAD: Error = (StatusCode::BAD_REQUEST, "Invalid proxy request");
const UNAVAILABLE: Error = (StatusCode::BAD_GATEWAY, "Upstream unavailable");

fn header_str<'a>(h: &'a HeaderMap, k: &str) -> &'a str {
    h.get(k).and_then(|s| s.to_str().ok()).unwrap_or_default()
}

fn strip_hop(h: &mut HeaderMap, ws: bool) {
    let names: Vec<_> = h
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(|s| s.trim().to_owned())
        .collect();
    for name in names {
        h.remove(name);
    }
    for k in [
        "connection",
        "proxy-connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ] {
        h.remove(k);
    }
    if ws {
        h.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
        h.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
    }
}

pub async fn handle(State(app): State<App>, mut req: Request) -> Result<Response, Error> {
    let mut r = Route::parse(&req)?;
    if let Some(reply) = app.first.control(&req, &r) {
        return Ok(reply);
    }
    if r.bridge {
        if let Some(scope) = r.scope.as_deref() {
            cookies::forward(req.headers_mut(), Some(scope), r.path(), r.port);
        } else {
            req.headers_mut().remove(header::COOKIE);
        }
        let mut response =
            crate::bridge::handle(app, req, r.port, &r.target, r.scope.as_deref()).await?;
        if let Some(scope) = &r.scope {
            cookies::store(response.headers_mut(), scope, r.path(), true);
        }
        return Ok(response);
    }
    let cold = startup::cold(&req, &r);
    let mut response = match app.first.claim(&req, &r) {
        Ok(Some(mut res)) => {
            finish(&req, &mut r, &mut res);
            return Ok(res);
        }
        Ok(None) => send(&app, &mut req, &r, cold).await?,
        Err((status, msg)) => {
            return Ok((status, [("cache-control", "no-store")], msg).into_response());
        }
    };
    if cold && startup::html(&response) {
        response = app.first.hold(&req, &r, response)
    }
    finish(&req, &mut r, &mut response);
    Ok(response)
}

async fn send(app: &App, req: &mut Request, r: &Route, cold: bool) -> Result<Response, Error> {
    let mut out = Request::new(std::mem::take(req.body_mut()));
    // Keep the host local and the request target byte-for-byte intact.
    let host = format!("localhost:{}", r.port);
    *out.uri_mut() = Uri::builder()
        .scheme("http")
        .authority(host.as_str())
        .path_and_query(r.target.as_str())
        .build()
        .map_err(|_| BAD)?;
    *out.method_mut() = r.method.clone().unwrap_or_else(|| req.method().clone());
    let h = out.headers_mut();
    *h = req.headers().clone();
    let ws = header_str(h, "upgrade").eq_ignore_ascii_case("websocket")
        && header_str(h, "connection")
            .split(',')
            .any(|v| v.trim().eq_ignore_ascii_case("upgrade"));
    strip_hop(h, ws);
    for k in req.headers().keys() {
        if k.as_str().starts_with("x-forwarded-")
            || k.as_str().starts_with("x-proxy-")
            || k == "forwarded"
        {
            h.remove(k);
        }
    }
    let owner = cold.then(|| cookies::cold_scope(h, r.port));
    cookies::forward(h, r.scope.as_deref().or(owner.as_deref()), r.path(), r.port);
    h.insert(header::HOST, host.parse().unwrap());
    h.insert(header::ORIGIN, format!("http://{host}").parse().unwrap());
    h.insert(header::REFERER, format!("http://{host}/").parse().unwrap());
    let mut res = app.http.request(out).await.map_err(|e| {
        eprintln!("Proxy failed on port {}: {e}", r.port);
        UNAVAILABLE
    })?;
    let upgrade = res.status() == StatusCode::SWITCHING_PROTOCOLS;
    if upgrade {
        if !ws || !header_str(res.headers(), "upgrade").eq_ignore_ascii_case("websocket") {
            return Err(UNAVAILABLE);
        }
        let local = hyper::upgrade::on(req);
        let remote = hyper::upgrade::on(&mut res);
        tokio::spawn(async move {
            if let Ok((a, b)) = tokio::try_join!(local, remote) {
                let _ =
                    tokio::io::copy_bidirectional(&mut TokioIo::new(a), &mut TokioIo::new(b)).await;
            }
        });
    }
    strip_hop(res.headers_mut(), upgrade);
    Ok(res.map(Body::new))
}

fn finish(req: &Request, r: &mut Route, res: &mut Response) {
    let status = res.status();
    let vary_html = !r.root() && req.method() == Method::GET && startup::html(res);
    let h = res.headers_mut();
    h.remove(DOC);
    if r.navigate {
        h.insert(DOC, HeaderValue::from_static("application"));
    }
    if r.public || r.relay {
        h.append(
            header::VARY,
            HeaderValue::from_static("X-Proxy-Toolkit-Navigation"),
        );
    }
    if let Some(scope) = &r.scope {
        cookies::store(h, scope, r.path(), r.public)
    }
    if vary_html {
        h.append(
            header::VARY,
            HeaderValue::from_static(
                "Sec-Fetch-Mode, Sec-Fetch-Dest, Accept, Cookie, X-Proxy-Toolkit-Navigation",
            ),
        );
    }
    let transport = r.root() || r.tunnel;
    if transport {
        h.remove(REDIRECT);
    }
    if !matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) {
        return;
    }
    if transport {
        h.append(
            header::VARY,
            HeaderValue::from_static("X-Proxy-Toolkit-Redirect"),
        );
        if r.relay || header_str(req.headers(), REDIRECT) == "relay" {
            h.insert(REDIRECT, status.to_string().parse().unwrap());
            *res.status_mut() = StatusCode::ACCEPTED;
            return;
        }
    }
    let location = header_str(h, "location");
    if r.method.is_none()
        && !location.is_empty()
        && let Some(mapped) = r.location(location, req.uri().path())
        && let Ok(value) = mapped.parse()
    {
        h.insert(header::LOCATION, value);
    }
}
