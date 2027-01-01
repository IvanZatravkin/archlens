//! highlight.js 11.10.0's parser (`lib/core.js`, `_highlight`) over the compiled grammar table.

mod matches;

use super::grammar::{GRAMMARS, Mode, RuleKind, SubLanguage};
use super::pattern::{Groups, Pattern};
use super::{HighlightError, Highlighter};
use std::collections::HashMap;
use std::rc::Rc;

const MAX_KEYWORD_HITS: usize = 7;

pub(super) struct Run {
    /// highlight.js's `value`.
    pub value: String,
    /// What a parent embeds for a sub-language: the parsed tree, even where `value` is plain text.
    tree: String,
    relevance: f64,
    /// Open modes at the end, for the next chunk of the same sub-language.
    stack: Vec<usize>,
}

enum Stop {
    Illegal,
    Runaway,
    Failed(HighlightError),
}

impl From<HighlightError> for Stop {
    fn from(error: HighlightError) -> Self {
        Self::Failed(error)
    }
}

/// highlight.js escapes these five; `html.ts` escapes only four for unhighlighted files.
pub(super) fn escape(text: &str, out: &mut String) {
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#x27;"),
            _ => out.push(c),
        }
    }
}

fn escaped(text: &str) -> String {
    let mut out = String::new();
    escape(text, &mut out);
    out
}

fn char_length(text: &str, at: usize) -> usize {
    text.get(at..)
        .and_then(|rest| rest.chars().next())
        .map_or(1, char::len_utf8)
}

#[derive(Clone, Copy)]
struct Found {
    rule: usize,
    start: usize,
    end: usize,
}

/// Where a search started, and the span it found.
type Search = (usize, Option<(usize, usize)>);

/// One `_highlight` call.
struct Parse<'h, 'c> {
    highlighter: &'h mut Highlighter,
    code: &'c str,
    /// Set when the code holds U+2028 or U+2029, which the faster anchors do not see.
    exact_lines: bool,
    language: &'static super::grammar::Language,
    stack: Vec<usize>,
    out: String,
    open: usize,
    buffer: String,
    relevance: f64,
    keyword_hits: HashMap<String, usize>,
    continuations: HashMap<String, Vec<usize>>,
    /// Rules using the same pattern search the same file with the same line semantics.
    searches: Vec<Option<Search>>,
    regex_index: usize,
    resume: bool,
    last_match: Option<(RuleKind, usize)>,
}

impl Highlighter {
    /// `language` must be a registered name.
    pub(super) fn run(
        &mut self,
        language: &str,
        code: &str,
        ignore_illegals: bool,
        continuation: Option<Vec<usize>>,
    ) -> Result<Run, HighlightError> {
        let (_, language) = GRAMMARS.language(language).expect("registered language");
        let mut parse = Parse {
            highlighter: self,
            code,
            exact_lines: code.contains(['\u{2028}', '\u{2029}']),
            language,
            stack: continuation.unwrap_or_else(|| vec![language.root]),
            out: String::new(),
            open: 0,
            buffer: String::new(),
            relevance: 0.0,
            keyword_hits: HashMap::new(),
            continuations: HashMap::new(),
            searches: vec![None; GRAMMARS.patterns.len()],
            regex_index: 0,
            resume: false,
            last_match: None,
        };
        for depth in 1..parse.stack.len() {
            if let Some(scope) = &GRAMMARS.modes[parse.stack[depth]].scope {
                parse.open_scope(parse.alias(scope));
            }
        }
        let stop = parse.scan(ignore_illegals).err();
        while parse.open > 0 {
            parse.close_scope();
        }
        let (value, relevance) = match stop {
            None => (parse.out.clone(), parse.relevance),
            Some(Stop::Illegal | Stop::Runaway) => (escaped(code), 0.0),
            Some(Stop::Failed(error)) => return Err(error),
        };
        Ok(Run {
            value,
            tree: parse.out,
            relevance,
            stack: parse.stack,
        })
    }

    fn pattern(&mut self, id: usize, exact_lines: bool) -> Result<Rc<Pattern>, HighlightError> {
        let slot = &mut self.patterns[id][usize::from(exact_lines)];
        if let Some(pattern) = slot {
            return Ok(Rc::clone(pattern));
        }
        let (source, ignore_case, unicode) = &GRAMMARS.patterns[id];
        let pattern =
            Pattern::new(source, *ignore_case, *unicode, exact_lines).map_err(|message| {
                HighlightError {
                    pattern: source.clone(),
                    message,
                    backtrack_limit: false,
                }
            })?;
        Ok(Rc::clone(slot.insert(Rc::new(pattern))))
    }

    /// highlight.js builds the matcher for `from` once per process, and building it renumbers the
    /// rules it holds for every matcher of that mode. A rule's number is `index - base[index]`.
    fn build_matcher(&mut self, mode: usize, from: usize) {
        let rules = GRAMMARS.modes[mode].rules.len();
        let (built, base) = self
            .matchers
            .entry(mode)
            .or_insert_with(|| (vec![false; rules], vec![0; rules]));
        if from < rules && !built[from] {
            built[from] = true;
            base[from..].fill(from);
        }
    }
}

impl Parse<'_, '_> {
    fn mode(&self) -> &'static Mode {
        &GRAMMARS.modes[*self.stack.last().expect("the root mode stays open")]
    }

    fn alias(&self, scope: &'static str) -> &'static str {
        self.language
            .class_name_aliases
            .get(scope)
            .map_or(scope, String::as_str)
    }

    fn open_scope(&mut self, scope: &str) {
        self.out.push_str("<span class=\"hljs-");
        for (i, piece) in scope.split('.').enumerate() {
            if i > 0 {
                self.out.push(' ');
            }
            self.out.push_str(piece);
            self.out.extend(std::iter::repeat_n('_', i));
        }
        self.out.push_str("\">");
        self.open += 1;
    }

    fn close_scope(&mut self) {
        if self.open > 0 {
            self.out.push_str("</span>");
            self.open -= 1;
        }
    }

    fn emit_keyword(&mut self, text: &str, scope: &str) {
        if !text.is_empty() {
            self.open_scope(scope);
            escape(text, &mut self.out);
            self.close_scope();
        }
    }

    fn scan(&mut self, ignore_illegals: bool) -> Result<(), Stop> {
        let code = self.code;
        let mut index = 0;
        let mut iterations = 0_usize;
        loop {
            iterations += 1;
            if !std::mem::take(&mut self.resume) {
                self.regex_index = 0;
            }
            let Some(found) = self.exec(index)? else {
                break;
            };
            let before = code.get(index..found.start).unwrap_or("");
            self.buffer.push_str(before);
            let processed = self.lexeme(found, ignore_illegals, iterations)?;
            index = found.start + processed;
        }
        self.buffer.push_str(code.get(index..).unwrap_or(""));
        self.process_buffer()?;
        Ok(())
    }

    /// The first of the current mode's rules from `from` on to match at or after `position`.
    fn matcher(&mut self, from: usize, position: usize) -> Result<Option<Found>, HighlightError> {
        let id = *self.stack.last().expect("the root mode stays open");
        self.highlighter.build_matcher(id, from);
        let mut best: Option<Found> = None;
        if position > self.code.len() {
            return Ok(None);
        }
        for (rule, &(pattern, _, _)) in GRAMMARS.modes[id].rules.iter().enumerate().skip(from) {
            let cached = self.searches[pattern].filter(|&(searched, result)| {
                searched <= position && result.is_none_or(|(start, _)| start >= position)
            });
            let result = match cached {
                Some((_, result)) => result,
                None => {
                    let result = self.find(pattern, self.code, position)?;
                    self.searches[pattern] = Some((position, result));
                    result
                }
            };
            if let Some((start, end)) = result
                && best.is_none_or(|best| start < best.start)
            {
                best = Some(Found { rule, start, end });
                if start == position {
                    break;
                }
            }
        }
        Ok(best)
    }

    fn find(
        &mut self,
        pattern: usize,
        text: &str,
        from: usize,
    ) -> Result<Option<(usize, usize)>, HighlightError> {
        self.highlighter
            .pattern(pattern, self.exact_lines)?
            .find(text, from)
            .map_err(|error| HighlightError {
                pattern: GRAMMARS.patterns[pattern].0.clone(),
                message: error.message,
                backtrack_limit: error.backtrack_limit,
            })
    }

    fn captures(&mut self, found: Found) -> Result<Groups, HighlightError> {
        let pattern = self.mode().rules[found.rule].0;
        self.highlighter
            .pattern(pattern, self.exact_lines)?
            .captures(self.code, found.start)
            .map_err(|error| HighlightError {
                pattern: GRAMMARS.patterns[pattern].0.clone(),
                message: error.message,
                backtrack_limit: error.backtrack_limit,
            })
    }

    /// `ResumableMultiRegex.exec`: after an ignored match, the remaining rules are tried at the
    /// same position before all rules are tried from the next one.
    fn exec(&mut self, index: usize) -> Result<Option<Found>, HighlightError> {
        let mut found = self.matcher(self.regex_index, index)?;
        if self.regex_index != 0 && found.is_none_or(|found| found.start != index) {
            let next = index + char_length(self.code, index);
            found = self.matcher(0, next)?;
        }
        if let Some(found) = found {
            let id = *self.stack.last().expect("the root mode stays open");
            let position = found.rule - self.highlighter.matchers[&id].1[found.rule];
            self.regex_index += position + 1;
            let rules = &GRAMMARS.modes[id].rules;
            if self.regex_index
                == rules
                    .iter()
                    .filter(|rule| rule.1 == RuleKind::Begin)
                    .count()
            {
                self.regex_index = 0;
            }
        }
        Ok(found)
    }

    fn process_buffer(&mut self) -> Result<(), HighlightError> {
        match &self.mode().sub_language {
            Some(sub_language) => self.process_sub_language(sub_language)?,
            None => self.process_keywords()?,
        }
        self.buffer.clear();
        Ok(())
    }

    fn process_keywords(&mut self) -> Result<(), HighlightError> {
        let mode = self.mode();
        let text = std::mem::take(&mut self.buffer);
        let Some(keywords) = &mode.keywords else {
            escape(&text, &mut self.out);
            return Ok(());
        };
        let mut done = 0;
        let mut from = 0;
        while from <= text.len() {
            let Some((start, end)) = self.find(mode.keyword_pattern, &text, from)? else {
                break;
            };
            let matched = &text[start..end];
            let word = if self.language.case_insensitive {
                matched.to_lowercase()
            } else {
                matched.to_owned()
            };
            if let Some((scope, relevance)) = keywords.get(&word) {
                let hits = self.keyword_hits.entry(word.clone()).or_default();
                *hits += 1;
                if *hits <= MAX_KEYWORD_HITS {
                    self.relevance += relevance;
                }
                // A scope starting `_` only counts towards relevance.
                if !scope.starts_with('_') {
                    escape(&text[done..start], &mut self.out);
                    self.emit_keyword(matched, self.alias(scope));
                    done = end;
                }
            }
            from = if end > start {
                end
            } else {
                end + char_length(&text, end)
            };
        }
        escape(&text[done..], &mut self.out);
        Ok(())
    }

    fn process_sub_language(&mut self, sub_language: &SubLanguage) -> Result<(), HighlightError> {
        if self.buffer.is_empty() {
            return Ok(());
        }
        let text = std::mem::take(&mut self.buffer);
        let (name, run) = match sub_language {
            SubLanguage::One(name) => {
                if !GRAMMARS.languages.contains_key(name) {
                    escape(&text, &mut self.out);
                    return Ok(());
                }
                let continuation = self.continuations.get(name).cloned();
                let run = self.highlighter.run(name, &text, true, continuation)?;
                self.continuations.insert(name.clone(), run.stack.clone());
                (Some(name), Some(run))
            }
            // `highlightAuto`: plain text has relevance 0 and wins ties, then list order does.
            SubLanguage::Auto(names) => {
                let mut best: (Option<&String>, Option<Run>) = (None, None);
                for name in names {
                    if GRAMMARS.language(name).is_none() {
                        continue;
                    }
                    let run = self.highlighter.run(name, &text, false, None)?;
                    if run.relevance > best.1.as_ref().map_or(0.0, |best| best.relevance) {
                        best = (Some(name), Some(run));
                    }
                }
                best
            }
        };
        let tree = run
            .as_ref()
            .map_or_else(|| escaped(&text), |run| run.tree.clone());
        if self.mode().relevance > 0.0 {
            self.relevance += run.map_or(0.0, |run| run.relevance);
        }
        match name {
            Some(name) => {
                self.out
                    .push_str(&format!("<span class=\"language-{name}\">{tree}</span>"));
            }
            None => self.out.push_str(&tree),
        }
        Ok(())
    }
}
