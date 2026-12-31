use super::{edits::Edits, quote};
use oxc_ast::{AstKind as K, ast::ChainExpression};
use oxc_semantic::{AstNodes, NodeId};
use oxc_span::GetSpan;
use std::collections::HashSet;

// Preserve short-circuiting and the receiver without moving arguments into a new scope.
pub fn lower(
    chain: &ChainExpression<'_>,
    nodes: &AstNodes<'_>,
    seen: &mut HashSet<NodeId>,
    out: &mut Edits,
    alias: &str,
) -> Option<()> {
    let mut id = chain.expression.node_id();
    let link = |opt| if opt { ".optional?." } else { "." };
    loop {
        let kind = nodes.kind(id);
        let span = kind.span();
        let next = match kind {
            K::StaticMemberExpression(m) => {
                out.replace(
                    m.object.span().end,
                    span.end,
                    format!(
                        "{}get({})",
                        link(m.optional),
                        quote(m.property.name.as_str())
                    ),
                );
                m.object.node_id()
            }
            K::ComputedMemberExpression(m) => {
                let key = m.expression.span();
                out.replace(
                    m.object.span().end,
                    key.start,
                    format!("{}get((", link(m.optional)),
                );
                out.replace(key.end, span.end, "))");
                m.object.node_id()
            }
            K::CallExpression(c) => {
                let start = c
                    .arguments
                    .first()
                    .map_or(span.end - 1, |arg| arg.span().start);
                out.replace(
                    c.callee.span().end,
                    start,
                    format!("{}call([", link(c.optional)),
                );
                out.replace(span.end - 1, span.end, "])");
                c.callee.node_id()
            }
            K::Super(_) | K::PrivateFieldExpression(_) => return None,
            K::ParenthesizedExpression(p)
                if p.expression
                    .without_parentheses()
                    .as_member_expression()
                    .is_some() =>
            {
                return None;
            }
            _ => {
                out.wrap(span, format!("{alias}.ref(("), "))");
                break;
            }
        };
        seen.insert(id);
        id = next;
    }
    Some(())
}
