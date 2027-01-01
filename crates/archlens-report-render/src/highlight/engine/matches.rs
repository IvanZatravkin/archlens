use super::super::grammar::{Callback, GRAMMARS, RuleKind, Scopes};
use super::super::pattern::Groups;
use super::{Found, HighlightError, Parse, Stop, char_length};

impl Parse<'_, '_> {
    /// Returns how many bytes of the code the match consumed.
    pub(super) fn lexeme(
        &mut self,
        found: Found,
        ignore_illegals: bool,
        iterations: usize,
    ) -> Result<usize, Stop> {
        let code = self.code;
        let lexeme = &code[found.start..found.end];
        let kind = self.mode().rules[found.rule].1;
        if kind == RuleKind::End
            && lexeme.is_empty()
            && self.last_match == Some((RuleKind::Begin, found.start))
        {
            let length = char_length(code, found.start);
            self.buffer
                .push_str(code.get(found.start..found.start + length).unwrap_or(""));
            return Ok(length);
        }
        self.last_match = Some((kind, found.start));
        match kind {
            RuleKind::Begin => return Ok(self.begin_match(found)?),
            RuleKind::Illegal if !ignore_illegals => return Err(Stop::Illegal),
            RuleKind::End => {
                if let Some(processed) = self.end_match(found)? {
                    return Ok(processed);
                }
            }
            RuleKind::Illegal => {}
        }
        if kind == RuleKind::Illegal && lexeme.is_empty() {
            return Ok(char_length(code, found.start));
        }
        if iterations > 100_000 && iterations > code[..found.start].encode_utf16().count() * 3 {
            return Err(Stop::Runaway);
        }
        self.buffer.push_str(lexeme);
        Ok(lexeme.len())
    }

    fn begin_match(&mut self, found: Found) -> Result<usize, HighlightError> {
        let code = self.code;
        let lexeme = &code[found.start..found.end];
        let id = self.mode().rules[found.rule]
            .2
            .expect("a begin rule opens a mode");
        let mode = &GRAMMARS.modes[id];
        let groups =
            if mode.on_begin.is_some() || matches!(mode.begin_scope, Some(Scopes::Multi(_))) {
                self.captures(found)?
            } else {
                Vec::new()
            };
        for callback in [mode.before_begin, mode.on_begin].into_iter().flatten() {
            let ignored = match callback {
                Callback::PrecedingDot => code[..found.start].ends_with('.'),
                Callback::Shebang => found.start != 0,
                Callback::JsxTag => !opens_tag(code, found.start, found.end),
                Callback::KeepBegin => {
                    let first = group(code, &groups, 1).map(str::to_owned);
                    self.highlighter.kept.insert(id, first);
                    false
                }
                Callback::SameEnd => false,
            };
            if ignored {
                if self.regex_index == 0 {
                    let length = char_length(code, found.start);
                    self.buffer
                        .push_str(code.get(found.start..found.start + length).unwrap_or(""));
                    return Ok(length);
                }
                self.resume = true;
                return Ok(0);
            }
        }
        if mode.skip {
            self.buffer.push_str(lexeme);
        } else {
            if mode.exclude_begin {
                self.buffer.push_str(lexeme);
            }
            self.process_buffer()?;
            if !mode.return_begin && !mode.exclude_begin {
                lexeme.clone_into(&mut self.buffer);
            }
        }
        self.start_mode(id, &groups)?;
        Ok(if mode.return_begin { 0 } else { lexeme.len() })
    }

    fn start_mode(&mut self, id: usize, groups: &Groups) -> Result<(), HighlightError> {
        let mode = &GRAMMARS.modes[id];
        if let Some(scope) = &mode.scope {
            self.open_scope(self.alias(scope));
        }
        match &mode.begin_scope {
            Some(Scopes::Wrap(scope)) => {
                let text = std::mem::take(&mut self.buffer);
                self.emit_keyword(&text, self.alias(scope));
            }
            Some(Scopes::Multi(scopes)) => {
                self.emit_groups(scopes, groups)?;
                self.buffer.clear();
            }
            None => {}
        }
        self.stack.push(id);
        Ok(())
    }

    fn emit_groups(
        &mut self,
        scopes: &'static [(usize, String)],
        groups: &Groups,
    ) -> Result<(), HighlightError> {
        for (number, scope) in scopes {
            let text = group(self.code, groups, *number).unwrap_or("");
            let scope = self.alias(scope);
            if scope.is_empty() {
                text.clone_into(&mut self.buffer);
                self.process_keywords()?;
                self.buffer.clear();
            } else {
                self.emit_keyword(text, scope);
            }
        }
        Ok(())
    }

    /// The depth of the mode this end match closes, looking outwards from `depth`.
    fn end_depth(
        &mut self,
        mut depth: usize,
        found: Found,
    ) -> Result<Option<usize>, HighlightError> {
        let code = self.code;
        loop {
            let id = self.stack[depth];
            let mode = &GRAMMARS.modes[id];
            let mut matched = match mode.end {
                Some(end) => self
                    .find(end, &code[found.start..], 0)?
                    .is_some_and(|(start, _)| start == 0),
                None => false,
            };
            if matched && matches!(mode.on_end, Some(Callback::SameEnd)) {
                let groups = self.captures(found)?;
                let first = group(code, &groups, 1);
                matched = self.highlighter.kept.get(&id).and_then(Option::as_deref) == first;
            }
            if matched {
                while depth > 0 && GRAMMARS.modes[self.stack[depth]].ends_parent {
                    depth -= 1;
                }
                return Ok(Some(depth));
            }
            if !mode.ends_with_parent || depth == 0 {
                return Ok(None);
            }
            depth -= 1;
        }
    }

    fn end_match(&mut self, found: Found) -> Result<Option<usize>, HighlightError> {
        let code = self.code;
        let lexeme = &code[found.start..found.end];
        let Some(depth) = self.end_depth(self.stack.len() - 1, found)? else {
            return Ok(None);
        };
        let origin = self.mode();
        match &origin.end_scope {
            Some(Scopes::Wrap(scope)) => {
                self.process_buffer()?;
                self.emit_keyword(lexeme, scope);
            }
            Some(Scopes::Multi(scopes)) => {
                let groups = self.captures(found)?;
                self.process_buffer()?;
                self.emit_groups(scopes, &groups)?;
            }
            None if origin.skip => self.buffer.push_str(lexeme),
            None => {
                if !(origin.return_end || origin.exclude_end) {
                    self.buffer.push_str(lexeme);
                }
                self.process_buffer()?;
                if origin.exclude_end {
                    lexeme.clone_into(&mut self.buffer);
                }
            }
        }
        let starts = GRAMMARS.modes[self.stack[depth]].starts;
        loop {
            let mode = self.mode();
            if mode.scope.is_some() {
                self.close_scope();
            }
            if !mode.skip && mode.sub_language.is_none() {
                self.relevance += mode.relevance;
            }
            self.stack.pop();
            if self.stack.len() <= depth.max(1) {
                break;
            }
        }
        if let Some(starts) = starts {
            // `starts` modes with multi-class scopes would read this end match's groups.
            let groups = match GRAMMARS.modes[starts].begin_scope {
                Some(Scopes::Multi(_)) => self.captures(found)?,
                _ => Vec::new(),
            };
            self.start_mode(starts, &groups)?;
        }
        Ok(Some(if origin.return_end { 0 } else { lexeme.len() }))
    }
}

fn group<'a>(code: &'a str, groups: &Groups, number: usize) -> Option<&'a str> {
    let (start, end) = (*groups.get(number)?)?;
    Some(&code[start..end])
}

/// The JavaScript grammars' `isTrulyOpeningTag`: whether `<name` starts JSX and not a type.
fn opens_tag(code: &str, start: usize, end: usize) -> bool {
    let after = &code[end..];
    match after.chars().next() {
        Some('<' | ',') => return false,
        Some('>') => {
            let closing = format!("</{}", &code[start + 1..end]);
            if !after.contains(&closing) {
                return false;
            }
        }
        _ => {}
    }
    let space = |c: char| c.is_whitespace() && c != '\u{85}' || c == '\u{feff}';
    let trimmed = after.trim_start_matches(space);
    if trimmed.starts_with('=') {
        return false;
    }
    let extends = trimmed.len() < after.len()
        && trimmed
            .strip_prefix("extends")
            .is_some_and(|rest| rest.starts_with(space));
    !extends
}
