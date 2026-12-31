use oxc_span::Span;

// Oxc uses UTF-8 offsets. Close nested edits in reverse order at shared boundaries.
#[derive(Default)]
pub struct Edits(Vec<(u32, i32, u32, String)>);
impl Edits {
    pub fn wrap(&mut self, span: Span, left: String, right: impl Into<String>) {
        let order = self.0.len() as i32 + 1;
        self.0.push((span.start, order, span.start, left));
        self.0.push((span.end, -order, span.end, right.into()));
    }
    pub fn replace(&mut self, start: u32, end: u32, text: impl Into<String>) {
        self.0.push((start, 0, end, text.into()))
    }
    pub fn emit(mut self, source: &str, offset: u32, declaration: String) -> Option<String> {
        if self.0.is_empty() {
            return Some(source.into());
        }
        self.replace(offset, offset, declaration);
        self.0.sort_unstable_by_key(|e| (e.0, e.1));
        let mut out = String::with_capacity(source.len() * 2);
        let mut pos = 0;
        for (start, _, end, text) in self.0 {
            out.push_str(source.get(pos..start as usize)?);
            out.push_str(&text);
            pos = end as usize;
        }
        out.push_str(source.get(pos..)?);
        Some(out)
    }
}
