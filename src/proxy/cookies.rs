use axum::http::{
    HeaderMap, HeaderName,
    header::{COOKIE, SET_COOKIE},
};
use base64::prelude::{BASE64_URL_SAFE_NO_PAD as B64, Engine};
const MARK: &str = ".__ptc.";

fn parts(name: &str) -> Option<(&str, String, String)> {
    let (key, encoded) = name.rsplit_once(MARK)?;
    let (s, p) = encoded.split_once('.')?;
    let scope = String::from_utf8(B64.decode(s).ok()?).ok()?;
    let path = String::from_utf8(B64.decode(p).ok()?).ok()?;
    if key.is_empty()
        || !scope.ends_with('/')
        || !super::route::valid_scope(&scope)
        || !path.starts_with('/')
    {
        return None;
    }
    Some((key, scope, path))
}
pub(super) fn fields(headers: &HeaderMap) -> impl Iterator<Item = (&str, &str)> {
    headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|h| h.to_str().ok())
        .flat_map(|s| s.split(';'))
        .filter_map(|item| item.trim().split_once('='))
}

pub(super) fn cold_scope(headers: &HeaderMap, port: u16) -> String {
    let suffix = format!("/proxy/{port}/");
    let mut scopes = fields(headers)
        .filter_map(|(k, _)| parts(k))
        .filter(|(k, s, _)| s.ends_with(&suffix) && !k.to_ascii_lowercase().starts_with("__host-"))
        .map(|(_, s, _)| s);
    if let Some(first) = scopes.next()
        && scopes.all(|s| s == first)
    {
        return first;
    }
    "!cold".into()
}

pub(super) fn forward(headers: &mut HeaderMap, scope: Option<&str>, path: &str, port: u16) {
    let mut keep = vec![];
    let mut changed = scope.is_some();
    let direct = format!("__pt_direct_{port}");
    for (key, value) in fields(headers) {
        if key == direct && value == "1"
            || key
                .strip_prefix("__pt_visit_")
                .is_some_and(|v| v.len() == 22)
        {
            changed = true;
            continue;
        }
        if let Some((name, owner, p)) = parts(key) {
            changed = true;
            if scope == Some(&owner)
                && path.strip_prefix(&p).is_some_and(|rest| {
                    rest.is_empty() || p.ends_with('/') || rest.starts_with('/')
                })
            {
                keep.push((p.len(), format!("{name}={value}")));
            }
        } else if scope.is_none() {
            keep.push((0, format!("{key}={value}")))
        }
    }
    if !changed {
        return;
    }
    keep.sort_by_key(|(len, _)| std::cmp::Reverse(*len));
    headers.remove(COOKIE);
    if !keep.is_empty() {
        let line = keep
            .into_iter()
            .map(|(_, s)| s)
            .collect::<Vec<_>>()
            .join("; ");
        if let Ok(v) = line.parse() {
            headers.insert(COOKIE, v);
        }
    }
}

pub(super) fn store(headers: &mut HeaderMap, scope: &str, path: &str, public: bool) {
    let originals: Vec<_> = headers.get_all(SET_COOKIE).iter().cloned().collect();
    headers.remove(SET_COOKIE);
    for line in originals {
        let Ok(line) = line.to_str() else { continue };
        let mut fields = line.split(';');
        let Some((name, value)) = fields.next().and_then(|s| s.split_once('=')) else {
            continue;
        };
        let name = name.trim();
        if name.parse::<HeaderName>().is_err() {
            continue;
        }
        let host = name.to_ascii_lowercase().starts_with("__host-");
        let mut cookie_path = "";
        let mut attrs = String::new();
        for f in fields {
            let (key, value) = f.split_once('=').unwrap_or((f, ""));
            if key.trim().eq_ignore_ascii_case("path") {
                cookie_path = value.trim();
                if !host {
                    continue;
                }
            }
            attrs.push(';');
            attrs.push_str(f);
        }
        if !cookie_path.starts_with('/') {
            cookie_path = path
                .rsplit_once('/')
                .map(|(dir, _)| dir)
                .filter(|p| !p.is_empty())
                .unwrap_or("/");
        }
        if public && !host {
            attrs.push_str("; Path=");
            attrs.push_str(&scope[..scope.len() - 1])
        }
        let line = format!(
            "{name}{MARK}{}.{}={value}{attrs}",
            B64.encode(scope),
            B64.encode(cookie_path)
        );
        if let Ok(v) = line.parse() {
            headers.append(SET_COOKIE, v);
        }
    }
}
