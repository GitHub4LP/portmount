mod chain;
mod edits;
use edits::Edits;
use oxc_allocator::Allocator;
use oxc_ast::{AstKind as K, ast::Expression};
use oxc_parser::Parser;
use oxc_semantic::SemanticBuilder;
use oxc_span::{GetSpan, SourceType, Span};
use std::collections::HashSet;
use wasm_bindgen::prelude::*;

fn quote(s: &str) -> String {
    serde_json::to_string(s).unwrap()
}
fn object(kind: K<'_>) -> Option<Span> {
    match kind {
        K::StaticMemberExpression(m) => Some(m.object.span()),
        K::ComputedMemberExpression(m) => Some(m.object.span()),
        _ => None,
    }
}
fn target(p: K<'_>, s: Span) -> bool {
    match p {
        K::AssignmentExpression(a) => a.left.span() == s,
        K::UpdateExpression(_)
        | K::AssignmentTargetRest(_)
        | K::ArrayAssignmentTarget(_)
        | K::AssignmentTargetPropertyProperty(_) => true,
        K::AssignmentTargetWithDefault(a) => a.binding.span() == s,
        K::UnaryExpression(u) => u.operator.is_delete(),
        K::ForInStatement(f) => f.left.span() == s,
        K::ForOfStatement(f) => f.left.span() == s,
        _ => false,
    }
}

fn call(out: &mut Edits, callee: &Expression<'_>, a: &str) {
    let e = callee.without_parentheses();
    let s = e.span();
    if e.is_super() || e.is_function() {
        return;
    }
    if e.as_member_expression()
        .is_some_and(|m| m.object().is_super())
    {
        out.wrap(s, format!("({a}.bindCall(("), format!("),this,{a}_u))"));
        return;
    }
    match e {
        Expression::StaticMemberExpression(m) => {
            out.wrap(s, format!("({a}.method(("), format!(",{a}_u))"));
            out.replace(
                m.object.span().end,
                s.end,
                format!("),{}", quote(m.property.name.as_str())),
            );
        }
        Expression::ComputedMemberExpression(m) => {
            out.wrap(s, format!("({a}.method(("), format!(",{a}_u))"));
            out.replace(m.object.span().end, m.expression.span().start, "),(");
            out.replace(m.expression.span().end, s.end, ")");
        }
        Expression::ChainExpression(_) => out.wrap(s, format!("({a}.bindReference("), "))"),
        _ => out.wrap(s, format!("({a}.callable(("), format!("),{a}_u))")),
    }
}

// Return None to retry the entire script with the JavaScript rewriter.
#[wasm_bindgen]
pub fn rewrite(
    source: &str,
    url: &str,
    auto: bool,
    fetch: &str,
    runtime_url: &str,
) -> Option<String> {
    if source.contains("/*@pt ") {
        return None;
    }
    let alloc = Allocator::default();
    let kind = if auto {
        SourceType::unambiguous()
    } else {
        SourceType::script()
    };
    let parsed = Parser::new(&alloc, source, kind).parse();
    if !parsed.diagnostics.is_empty() {
        return None;
    }
    let program = parsed.program;
    let info = SemanticBuilder::new_compiler()
        .with_build_nodes(true)
        .build(&program);
    if !info.diagnostics.is_empty() {
        return None;
    }
    let sem = info.semantic;
    let nodes = sem.nodes();
    let offset = program
        .directives
        .last()
        .map(|d| d.span.end)
        .or_else(|| program.hashbang.as_ref().map(|h| h.span.end))
        .unwrap_or(0);
    let hash = url
        .bytes()
        .chain([0])
        .chain(source.bytes())
        .fold(2166136261u32, |h, c| {
            (h ^ u32::from(c)).wrapping_mul(16777619)
        });
    let alias = format!("__p{hash:x}");
    let a = alias.as_str();
    let mut out = Edits::default();
    let mut functions = Vec::new();
    let mut chains = HashSet::new();
    for node in nodes.iter() {
        let k = node.kind();
        let s = k.span();
        if chains.contains(&node.id()) {
            continue;
        }
        let parent = nodes.parent_kind(node.id());
        let (p, position) = if matches!(parent, K::ParenthesizedExpression(_)) {
            let mut pos = s;
            let mut ancestors = nodes.ancestor_kinds(node.id());
            loop {
                let n = ancestors.next()?;
                if !matches!(n, K::ParenthesizedExpression(_)) {
                    break (n, pos);
                }
                pos = n.span()
            }
        } else {
            (parent, s)
        };
        let is_object = object(p) == Some(position);
        let called = match p {
            K::CallExpression(c) => c.callee.span() == position,
            K::TaggedTemplateExpression(t) => t.tag.span() == position,
            _ => false,
        };
        let ctor = matches!(p, K::NewExpression(n) if n.callee.span() == position);
        let read = !is_object && !called && !ctor && !target(p, position);
        match k {
            K::Function(f) => {
                let (span, is_static) = match parent {
                    K::ObjectMethodProperty(m) if m.value.span == s => (m.span, false),
                    K::MethodDefinition(m) if m.value.span == s => (m.span, m.r#static),
                    _ => (s, false),
                };
                functions.push((f.body.as_ref()?.span.start, span, is_static));
            }
            K::ArrowFunctionExpression(f) => functions.push((f.body.span().start, s, false)),
            K::Class(c) => functions.push((c.body.span.start, s, false)),
            K::WithStatement(_)
            | K::PrivateFieldExpression(_)
            | K::ImportDeclaration(_)
            | K::ExportAllDeclaration(_)
            | K::ExportNamedDeclaration(_)
            | K::ExportDefaultDeclaration(_) => return None,
            K::BindingIdentifier(i)
                if i.name.starts_with(a)
                    || (i.name == "location"
                        && sem.scoping().symbol_scope_id(i.symbol_id.get()?)
                            == sem.scoping().root_scope_id())
                    || auto && i.name == "__proxyToolkitRuntime" =>
            {
                return None;
            }
            K::IdentifierReference(i) => {
                if i.name.starts_with(a) || i.name == "eval" {
                    return None;
                }
                let reference = sem.scoping().get_reference(i.reference_id.get()?);
                if i.name == "location" && reference.is_write() && reference.symbol_id().is_none() {
                    return None;
                }
                if !read
                    || reference.is_write()
                    || !reference.is_read()
                    || matches!(p, K::UnaryExpression(u) if u.operator.is_typeof() && reference.symbol_id().is_none())
                {
                    continue;
                }
                if matches!(p, K::ObjectProperty(prop) if prop.shorthand) {
                    if i.name == "__proto__" {
                        return None;
                    }
                    out.wrap(s, format!("{}:({a}.value((", i.name.as_str()), ")))");
                } else {
                    out.wrap(s, format!("({a}.value(("), ")))")
                }
            }
            K::ThisExpression(_) if read => out.wrap(s, format!("({a}.value(("), ")))"),
            K::StaticMemberExpression(_) | K::ComputedMemberExpression(_) => {
                if read {
                    out.wrap(s, format!("({a}.value(("), ")))")
                }
                if !called {
                    let base = object(k)?;
                    if base.source_text(source) != "super" {
                        let view = if ctor { "value" } else { "wrap" };
                        out.wrap(base, format!("({a}.{view}(("), ")))");
                    }
                }
            }
            K::CallExpression(c) => {
                if c.callee.is_super() {
                    continue;
                }
                if !is_object {
                    out.wrap(s, format!("({a}.value(("), ")))")
                }
                call(&mut out, &c.callee, a)
            }
            K::NewExpression(_) if !is_object => out.wrap(s, format!("({a}.value(("), ")))"),
            K::TaggedTemplateExpression(t) => {
                if !is_object {
                    out.wrap(s, format!("({a}.value(("), ")))")
                }
                call(&mut out, &t.tag, a)
            }
            K::ChainExpression(c) => {
                if matches!(p, K::UnaryExpression(u) if u.operator.is_delete()) {
                    return None;
                }
                out.wrap(s, "(".into(), if called { ")" } else { ".value)" });
                chain::lower(c, nodes, &mut chains, &mut out, a)?;
            }
            K::ImportMeta(_) => out.wrap(s, format!("({a}.moduleMeta("), format!(",{a}_u))")),
            K::ImportExpression(i) => {
                let options = if i.options.is_some() { "null" } else { fetch };
                out.wrap(
                    i.source.span(),
                    format!("{a}.importURL(("),
                    format!("),{a}_u,{options})"),
                );
            }
            _ => {}
        }
    }
    if out.is_empty() {
        return Some(source.into());
    }
    for (at, span, is_static) in functions {
        let flag = if is_static { "s" } else { "" };
        out.replace(
            at,
            at,
            format!("/*@pt {}:{at}:{}{flag}*/", span.start, span.end),
        );
    }
    let declaration = if program.source_type.is_module() {
        format!(
            "\nimport {a} from {};const {a}_u={};\n",
            quote(runtime_url),
            quote(url)
        )
    } else {
        let runtime = if auto {
            "__proxyToolkitRuntime"
        } else {
            "this[\"__proxyToolkitRuntime\"]"
        };
        format!("\nvar {a}={runtime},{a}_u={};\n", quote(url))
    };
    out.emit(source, offset, declaration)
}
