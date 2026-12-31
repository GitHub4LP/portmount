use super::*;
use base64::prelude::{BASE64_URL_SAFE_NO_PAD as B64, Engine};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::{Deserialize, Serialize};
use url::{Position, Url};

#[derive(Deserialize, Serialize, Debug)]
#[serde(deny_unknown_fields)]
pub(super) struct Context {
    v: u8,
    scope: String,
    entry: String,
    uri: String,
    depth: u8,
    slash: bool,
    navigate: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    method: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    first: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    relay: Option<bool>,
}

fn present<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

fn valid_percent(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.iter().enumerate().all(|(i, b)| {
        *b != b'%'
            || bytes
                .get(i + 1..i + 3)
                .is_some_and(|s| s.iter().all(u8::is_ascii_hexdigit))
    })
}
pub(super) fn valid_scope(path: &str) -> bool {
    path.starts_with('/')
        && !path.starts_with("//")
        && !path.contains(['?', '#', '\\'])
        && path.is_ascii()
        && valid_percent(path)
        && path.parse::<axum::http::uri::PathAndQuery>().is_ok()
}
impl Context {
    // Treat incomplete envelopes as application queries.
    fn decode(query: &str, path: &str, port: u16) -> Option<Self> {
        let bytes = B64.decode(query.strip_prefix("__pt_root=")?).ok()?;
        let ctx: Self = serde_json::from_slice(&bytes).ok()?;
        if let Some(id) = &ctx.first
            && (ctx.v != 2
                || !ctx.navigate
                || !ctx.method.is_empty()
                || B64.decode(id).ok()?.len() != 16)
        {
            return None;
        }
        if !matches!(ctx.v, 1 | 2)
            || ctx.depth > 8
            || !valid_scope(&ctx.scope)
            || !ctx.scope.ends_with('/')
            || !valid_scope(&ctx.entry)
            || !ctx.uri.starts_with('/')
            || ctx.uri.contains('#')
            || (ctx.v == 2
                && (ctx.scope != format!("{}/", ctx.entry)
                    || !ctx.entry.ends_with(&format!("/proxy/{port}"))
                    || path != format!("/proxy/{port}/")))
            || ctx.relay.is_some_and(|r| !r || ctx.navigate)
        {
            return None;
        }
        Some(ctx)
    }
}

pub(super) struct Route {
    pub port: u16,
    pub target: String,
    pub method: Option<Method>,
    pub tunnel: bool,
    pub bridge: bool,
    pub public: bool,
    pub navigate: bool,
    pub relay: bool,
    pub scope: Option<String>,
    ctx: Option<Context>,
}
impl Route {
    pub fn parse(request: &Request) -> Result<Self, Error> {
        let path = request.uri().path();
        let raw = request.uri().query().unwrap_or("");
        let rest = path.strip_prefix("/proxy/").ok_or(BAD)?;
        let (number, tail) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
        let port = number.parse::<u16>().ok().filter(|p| *p != 0).ok_or(BAD)?;
        let tunnel = tail.is_empty();
        let nav = header_str(request.headers(), NAV);
        let public = !nav.is_empty() && nav != "1";
        let mut ctx = None;
        let mut method = String::new();
        let mut bridge = false;
        let mut scope = None;
        let matches_mount =
            |s: &str| valid_scope(s) && !s.contains(';') && s.ends_with(&format!("/proxy/{port}/"));
        let original = || {
            request.uri().path_and_query().unwrap().as_str()[path.len() - tail.len()..].to_owned()
        };
        let target = if public {
            if tunnel || !matches_mount(nav) {
                return Err(BAD);
            }
            scope = Some(nav.to_owned());
            original()
        } else if let Some(data) = Context::decode(raw, path, port) {
            method = data.method.clone();
            if data.v == 2 {
                scope = Some(data.scope.clone())
            }
            let out = data.uri.clone();
            ctx = Some(data);
            out
        } else if tunnel {
            let mut uri = String::new();
            for (k, v) in url::form_urlencoded::parse(raw.as_bytes()) {
                match k.as_ref() {
                    "u" => uri = v.into_owned(),
                    "m" => method = v.into_owned(),
                    "ws" => bridge = v == "1",
                    _ => {}
                }
            }
            if bridge {
                match header_str(request.headers(), "x-proxy-toolkit-bridge") {
                    "" | "1" => {}
                    value if matches_mount(value) => scope = Some(value.to_owned()),
                    _ => return Err(BAD),
                }
                if request.method() == Method::POST {
                    uri = "/".into()
                }
            }
            uri
        } else {
            original()
        };
        if !target.starts_with('/')
            || target.contains('#')
            || !valid_percent(target.split('?').next().unwrap_or(""))
        {
            return Err(BAD);
        }
        let method = if method.is_empty() {
            None
        } else {
            Some(method.parse().map_err(|_| BAD)?)
        };
        let navigate = !nav.is_empty() || ctx.as_ref().is_some_and(|c| c.navigate);
        let relay = ctx.as_ref().is_some_and(|c| c.relay == Some(true));
        Ok(Self {
            port,
            target,
            method,
            tunnel,
            bridge,
            public,
            navigate,
            relay,
            scope,
            ctx,
        })
    }
    pub fn root(&self) -> bool {
        self.public || self.ctx.is_some()
    }
    pub fn first(&self) -> Option<&str> {
        self.ctx.as_ref().and_then(|c| c.first.as_deref())
    }
    pub fn path(&self) -> &str {
        self.target.split('?').next().unwrap_or("/")
    }
    pub fn location(&mut self, location: &str, path: &str) -> Option<String> {
        if location.contains('\\')
            || location.starts_with("///")
            || !valid_percent(location.split(['?', '#']).next()?)
        {
            return None;
        }
        let base = Url::parse(&format!("http://localhost:{}{}", self.port, self.target)).ok()?;
        let url = base.join(location).ok()?;
        if url.origin() != base.origin() || !url.username().is_empty() || url.password().is_some() {
            return None;
        }
        let uri = &url[Position::BeforePath..Position::AfterQuery];
        let hash = &url[Position::AfterQuery..];
        if let Some(scope) = &self.scope
            && self.navigate
        {
            return Some(format!("{scope}{}{hash}", &uri[1..]));
        }
        if let Some(ctx) = &mut self.ctx {
            if ctx.navigate {
                return Some(format!("{}{}{hash}", ctx.scope, &uri[1..]));
            }
            ctx.uri = uri.to_owned();
            let mut prefix = ctx.scope.clone();
            if ctx.v == 1 {
                prefix.push_str(&url.path()[1..]);
                prefix = if ctx.slash && prefix.to_ascii_lowercase().contains("%2f") {
                    ctx.entry.clone()
                } else {
                    encode_path(&prefix, ctx.depth)
                };
            }
            let encoded = B64.encode(serde_json::to_vec(ctx).ok()?);
            return Some(format!("{prefix}?__pt_root={encoded}{hash}"));
        }
        let parent = "../".repeat(path.matches('/').count().saturating_sub(1));
        Some(format!("{parent}proxy/{}{uri}{hash}", self.port))
    }
}

// Mirror encodeURIComponent only on segments that already contain escapes.
fn encode_path(path: &str, depth: u8) -> String {
    const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*')
        .remove(b'\'')
        .remove(b'(')
        .remove(b')');
    path.split('/')
        .map(|s| {
            let mut out = s.to_owned();
            if s.contains('%') {
                for _ in 0..depth {
                    out = utf8_percent_encode(&out, COMPONENT).to_string()
                }
            }
            out
        })
        .collect::<Vec<_>>()
        .join("/")
}
