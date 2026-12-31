// Hold one upstream stream per visit until the bound client claims it.
use super::*;
use axum::response::Html;
use base64::prelude::{BASE64_STANDARD, BASE64_URL_SAFE_NO_PAD as B64, Engine};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};

const VISIT: &str = "x-proxy-toolkit-visit-client";
const START: &str = "x-proxy-toolkit-start";
const RESUME: &str = "x-proxy-toolkit-resume";
const TTL: Duration = Duration::from_secs(60);
const GONE: Error = (StatusCode::GONE, "Initial document is no longer available");
static SCRIPT: LazyLock<(String, String)> = LazyLock::new(|| {
    let sum = Sha256::digest(crate::assets::CLIENT);
    (
        format!("__pt_start={}", B64.encode(sum)),
        format!("sha256-{}", BASE64_STANDARD.encode(sum)),
    )
});

enum Binding {
    Pending(String),
    Client(String),
    Cookie(String),
}
struct Document {
    response: Response,
    host: String,
    port: u16,
    uri: String,
    binding: Binding,
    expires: tokio::time::Instant,
}
#[derive(Default)]
pub(crate) struct FirstVisits(Arc<Mutex<HashMap<String, Document>>>);

pub(super) fn cold(req: &Request, r: &Route) -> bool {
    let h = req.headers();
    !r.root()
        && !r.tunnel
        && req.method() == Method::GET
        && !h.contains_key("range")
        && !h.contains_key("upgrade")
        && header_str(h, "sec-fetch-mode") == "navigate"
        // A service worker forwarding a navigation can reset its destination.
        && matches!(header_str(h, "sec-fetch-dest"), "document" | "empty")
        && header_str(h, "accept").contains("text/html")
        && !r.navigate
        && !cookies::fields(h).any(|(k, v)| v == "1" && k == format!("__pt_direct_{}", r.port))
}
pub(super) fn html(res: &Response) -> bool {
    let h = res.headers();
    let kind = |name| header_str(h, name).split(';').next().unwrap_or("").trim();
    !matches!(res.status().as_u16(),100..=199|204..=206|300..=399)
        && !(res.status() == 401 && h.contains_key("www-authenticate")
            || res.status() == 407 && h.contains_key("proxy-authenticate"))
        && !h.contains_key("content-range")
        && header_str(h, "content-length") != "0"
        && kind("content-type").eq_ignore_ascii_case("text/html")
        && !kind("content-disposition").eq_ignore_ascii_case("attachment")
}

fn visit_id(proof: &str) -> String {
    B64.encode(&Sha256::digest(proof)[..16])
}
fn nonce() -> String {
    B64.encode(rand::random::<[u8; 32]>())
}
fn referrer(h: &HeaderMap) -> Option<String> {
    let url = header_str(h, "referer").parse::<axum::http::Uri>().ok()?;
    if url.authority()?.as_str() != header_str(h, "host")
        && header_str(h, "sec-fetch-site") != "same-origin"
    {
        return None;
    }
    let id = url.query()?.strip_prefix("__pt_from=")?;
    (id.len() == 22).then(|| id.to_owned())
}
fn no_store(mut res: Response) -> Response {
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

impl FirstVisits {
    pub(super) fn control(&self, req: &Request, r: &Route) -> Option<Response> {
        let query = req.uri().query()?;
        let h = req.headers();
        if !r.root()
            && !r.tunnel
            && req.method() == Method::GET
            && header_str(h, "sec-fetch-dest") == "script"
            && query == SCRIPT.0
        {
            return Some(crate::assets::script(crate::assets::CLIENT));
        }
        let proof = header_str(h, START);
        if query != "__pt_start=bind" || proof.is_empty() {
            return None;
        }
        Some(no_store(self.bind(req, r.port, proof).into_response()))
    }

    fn bind(&self, req: &Request, port: u16, proof: &str) -> Result<Response, Error> {
        if req.method() != Method::POST || proof.len() != 43 {
            return Err(GONE);
        }
        let h = req.headers();
        let id = visit_id(proof);
        let mut docs = self.0.lock().unwrap();
        let doc = docs.get_mut(&id).ok_or(GONE)?;
        if !matches!(&doc.binding, Binding::Pending(expected) if expected == proof)
            || doc.port != port
            || doc.host != header_str(h, "host")
            || doc.expires <= tokio::time::Instant::now()
        {
            return Err(GONE);
        }
        let client = header_str(h, VISIT);
        let suffix = if client.is_empty() {
            doc.uri.split('?').next().unwrap()
        } else {
            "/"
        };
        if client.len() > 128 || req.uri().path() != format!("/proxy/{port}{suffix}") {
            return Err(BAD);
        }
        let mut reply = id.clone().into_response();
        doc.binding = if !client.is_empty() {
            Binding::Client(client.to_owned())
        } else {
            if referrer(h).as_deref() != Some(&id) {
                return Err((
                    StatusCode::CONFLICT,
                    "Cannot identify the direct navigation",
                ));
            }
            let value = nonce();
            let secure = if header_str(h, "origin").starts_with("https://") {
                "; Secure"
            } else {
                ""
            };
            let cookie = format!(
                "__pt_visit_{id}={value}; Path=/; HttpOnly; SameSite=Strict; Max-Age={}{secure}",
                TTL.as_secs()
            );
            reply
                .headers_mut()
                .append(header::SET_COOKIE, cookie.parse().unwrap());
            Binding::Cookie(value)
        };
        Ok(reply)
    }

    pub(super) fn claim(&self, req: &Request, r: &Route) -> Result<Option<Response>, Error> {
        let h = req.headers();
        let explicit = r.first().unwrap_or_else(|| header_str(h, RESUME));
        let id = if !explicit.is_empty() {
            explicit.to_owned()
        } else {
            if header_str(h, "sec-fetch-mode") != "navigate" {
                return Ok(None);
            }
            let Some(id) = referrer(h) else {
                return Ok(None);
            };
            id
        };
        let cookie = format!("__pt_visit_{id}");
        let value = cookies::fields(h)
            .find(|(key, _)| *key == cookie)
            .map(|(_, v)| v);
        let mut docs = self.0.lock().unwrap();
        let host = header_str(h, "host");
        let found = docs.get(&id).filter(|d| d.host == host && d.port == r.port);
        if explicit.is_empty()
            && value.is_none()
            && !found.is_some_and(|d| matches!(d.binding, Binding::Cookie(_)))
        {
            return Ok(None);
        }
        let doc = found.ok_or(GONE)?;
        let client = header_str(h, VISIT);
        let matches = match &doc.binding {
            Binding::Client(key) => key == client,
            Binding::Cookie(key) => client.is_empty() && value == Some(key.as_str()),
            Binding::Pending(_) => false,
        };
        if !matches
            || req.method() != Method::GET
            || doc.uri != r.target
            || doc.expires <= tokio::time::Instant::now()
        {
            return Err(GONE);
        }
        let mut res = docs.remove(&id).unwrap().response;
        if client.is_empty() {
            res.headers_mut().append(
                header::SET_COOKIE,
                format!("{cookie}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0")
                    .parse()
                    .unwrap(),
            );
        }
        res.headers_mut().append(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        );
        Ok(Some(res))
    }

    pub(super) fn hold(&self, req: &Request, r: &Route, res: Response) -> Response {
        let port = r.port;
        let proof = nonce();
        let id = visit_id(&proof);
        let path = req
            .uri()
            .path()
            .replace('&', "&amp;")
            .replace('"', "&quot;")
            .replace('<', "&lt;")
            .replace('>', "&gt;");
        let page = format!(
            r#"<!doctype html><html lang="en"><meta charset="utf-8"><title>Open application</title><link rel="icon" href="data:,"><p role="status">Opening application…</p><script src="?{}" crossorigin="anonymous" integrity="{}" data-pt-port="{port}" data-pt-path="{path}" data-pt-first="{proof}" data-pt-visit="{id}"></script></html>"#,
            SCRIPT.0, SCRIPT.1
        );
        let mut reply = no_store((res.status(), Html(page)).into_response());
        let h = reply.headers_mut();
        h.insert("referrer-policy", HeaderValue::from_static("same-origin"));
        h.insert(
            "x-content-type-options",
            HeaderValue::from_static("nosniff"),
        );
        h.insert("content-security-policy",HeaderValue::from_static("default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"));
        for name in [
            "cross-origin-opener-policy",
            "cross-origin-embedder-policy",
            "cross-origin-resource-policy",
            "permissions-policy",
            "referrer-policy",
            "origin-agent-cluster",
            "x-frame-options",
            "document-policy",
            "content-security-policy-report-only",
            "integrity-policy",
            "integrity-policy-report-only",
            "reporting-endpoints",
            "report-to",
            "content-security-policy",
        ] {
            if name == "referrer-policy" && res.headers().contains_key(name) {
                h.remove(name);
            }
            for value in res.headers().get_all(name) {
                h.append(name, value.clone());
            }
        }
        let mut docs = self.0.lock().unwrap();
        if docs.len() >= 128 || docs.contains_key(&id) {
            return no_store(
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    [("retry-after", "1")],
                    "Too many pending first navigations",
                )
                    .into_response(),
            );
        }
        let expires = tokio::time::Instant::now() + TTL;
        docs.insert(
            id.clone(),
            Document {
                response: res,
                host: header_str(req.headers(), "host").to_owned(),
                port,
                uri: r.target.clone(),
                binding: Binding::Pending(proof),
                expires,
            },
        );
        let pool = Arc::downgrade(&self.0);
        tokio::spawn(async move {
            tokio::time::sleep_until(expires).await;
            if let Some(pool) = pool.upgrade() {
                pool.lock().unwrap().remove(&id);
            }
        });
        reply
    }
}
