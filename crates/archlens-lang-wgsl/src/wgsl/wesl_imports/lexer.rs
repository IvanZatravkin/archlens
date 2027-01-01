#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    LBrace,
    RBrace,
    Comma,
    Semi,
    At,
    Colon2,
    Ident,
    Other,
    Eof,
}

#[derive(Clone, Copy)]
pub(super) struct Token<'a> {
    kind: Kind,
    text: &'a str,
    line: u32,
    column: u32,
    end_line: u32,
    end_column: u32,
}

impl<'a> Token<'a> {
    pub(super) fn kind(self) -> Kind {
        self.kind
    }

    pub(super) fn text(self) -> &'a str {
        self.text
    }

    pub(super) fn line(self) -> u32 {
        self.line
    }

    pub(super) fn column(self) -> u32 {
        self.column
    }
}

struct Lexer<'a> {
    source: &'a str,
    index: usize,
    line: u32,
    column: u32,
    lookahead: Option<Token<'a>>,
}

impl<'a> Lexer<'a> {
    fn advance(&mut self) {
        let Some(ch) = self.source[self.index..].chars().next() else {
            return;
        };
        self.index += ch.len_utf8();
        if ch == '\n' {
            self.line += 1;
            self.column = 1;
        } else {
            self.column += ch.len_utf16() as u32;
        }
    }

    fn skip_trivia(&mut self) {
        loop {
            let rest = &self.source[self.index..];
            if rest.starts_with([' ', '\t', '\n', '\r']) {
                self.advance();
            } else if rest.starts_with("//") {
                while self.index < self.source.len() && !self.source[self.index..].starts_with('\n')
                {
                    self.advance();
                }
            } else if rest.starts_with("/*") {
                self.advance();
                self.advance();
                let mut depth = 1;
                while self.index < self.source.len() && depth > 0 {
                    let rest = &self.source[self.index..];
                    if rest.starts_with("/*") {
                        depth += 1;
                        self.advance();
                    } else if rest.starts_with("*/") {
                        depth -= 1;
                        self.advance();
                    }
                    self.advance();
                }
            } else {
                return;
            }
        }
    }

    fn read(&mut self) -> Token<'a> {
        self.skip_trivia();
        let source = self.source;
        let (line, column, start) = (self.line, self.column, self.index);
        let rest = &source[start..];
        let word = |c: char| c == '_' || unicode_ident::is_xid_continue(c);
        let kind = match rest.chars().next() {
            None => Kind::Eof,
            Some(':') if rest.starts_with("::") => {
                self.advance();
                self.advance();
                Kind::Colon2
            }
            Some(c) if word(c) => {
                while source[self.index..].chars().next().is_some_and(word) {
                    self.advance();
                }
                if c == '_' || unicode_ident::is_xid_start(c) {
                    Kind::Ident
                } else {
                    Kind::Other
                }
            }
            Some(c) => {
                self.advance();
                match c {
                    '{' => Kind::LBrace,
                    '}' => Kind::RBrace,
                    ',' => Kind::Comma,
                    ';' => Kind::Semi,
                    '@' => Kind::At,
                    _ => Kind::Other,
                }
            }
        };
        Token {
            kind,
            text: &source[start..self.index],
            line,
            column,
            end_line: self.line,
            end_column: self.column,
        }
    }

    fn peek(&mut self) -> Token<'a> {
        match self.lookahead {
            Some(token) => token,
            None => {
                let token = self.read();
                self.lookahead = Some(token);
                token
            }
        }
    }

    fn take(&mut self) -> Token<'a> {
        let token = self.peek();
        self.lookahead = None;
        token
    }
}

pub(super) struct Leaf<'a> {
    segments: Vec<&'a str>,
    alias: Option<&'a str>,
    line: u32,
    column: u32,
    end_line: u32,
    end_column: u32,
}

impl<'a> Leaf<'a> {
    pub(super) fn local_name(&self) -> &'a str {
        self.alias
            .or(self.segments.last().copied())
            .unwrap_or_default()
    }

    pub(super) fn segments(&self) -> &[&'a str] {
        &self.segments
    }

    pub(super) fn alias(&self) -> Option<&'a str> {
        self.alias
    }

    pub(super) fn line(&self) -> u32 {
        self.line
    }

    pub(super) fn column(&self) -> u32 {
        self.column
    }

    pub(super) fn end_line(&self) -> u32 {
        self.end_line
    }

    pub(super) fn end_column(&self) -> u32 {
        self.end_column
    }
}

pub(super) struct Statement<'a> {
    lexer: Lexer<'a>,
    end_line: u32,
    end_column: u32,
    raw_parts: Vec<&'a str>,
    leaves: Vec<Leaf<'a>>,
}

impl<'a> Statement<'a> {
    pub(super) fn new(source: &'a str) -> Self {
        Self {
            lexer: Lexer {
                source,
                index: 0,
                line: 1,
                column: 1,
                lookahead: None,
            },
            end_line: 1,
            end_column: 1,
            raw_parts: Vec::new(),
            leaves: Vec::new(),
        }
    }

    pub(super) fn top_level_next(&mut self) -> Token<'a> {
        self.lexer.take()
    }

    pub(super) fn begin_import(&mut self, token: Token<'a>) {
        self.end_line = token.end_line;
        self.end_column = token.end_column;
        self.raw_parts.clear();
        self.leaves.clear();
    }

    pub(super) fn next(&mut self) -> Token<'a> {
        let token = self.lexer.take();
        self.end_line = token.end_line;
        self.end_column = token.end_column;
        if !token.text.is_empty() {
            self.raw_parts.push(token.text);
        }
        token
    }

    pub(super) fn peek(&mut self) -> Token<'a> {
        self.lexer.peek()
    }

    pub(super) fn end(&self) -> (u32, u32) {
        (self.end_line, self.end_column)
    }

    pub(super) fn raw_specifier(&self) -> String {
        self.raw_parts.join(" ")
    }

    pub(super) fn leaves(&mut self) -> std::vec::Drain<'_, Leaf<'a>> {
        self.leaves.drain(..)
    }

    pub(super) fn branch(&mut self, prefix: &[&'a str]) -> Result<(), String> {
        let shown = |text: &str| {
            if text.is_empty() {
                "EOF".to_owned()
            } else {
                text.to_owned()
            }
        };
        let token = self.peek();
        if !prefix.is_empty() && token.text == "*" {
            let star = self.next();
            let mut segments = prefix.to_vec();
            segments.push("*");
            self.leaves.push(Leaf {
                segments,
                alias: None,
                line: star.line,
                column: star.column,
                end_line: star.end_line,
                end_column: star.end_column,
            });
            return Ok(());
        }
        if token.kind == Kind::LBrace {
            self.next();
            if self.peek().kind == Kind::RBrace {
                return Err("Empty import group".to_owned());
            }
            loop {
                self.branch(prefix)?;
                match self.peek().kind {
                    Kind::Comma => {
                        self.next();
                        if self.peek().kind == Kind::RBrace {
                            break;
                        }
                    }
                    Kind::RBrace => break,
                    _ => {
                        return Err(format!(
                            "Unexpected token \"{}\" in import group",
                            shown(self.peek().text)
                        ));
                    }
                }
            }
            self.next();
            return Ok(());
        }
        let is_name = |token: Token<'_>| token.kind == Kind::Ident && token.text != "as";
        if !is_name(token) {
            return Err(format!(
                "Unexpected token \"{}\" in import declaration",
                shown(token.text)
            ));
        }
        let start = self.next();
        let mut segments = prefix.to_vec();
        segments.push(start.text);
        let (mut end_line, mut end_column, mut alias) = (start.end_line, start.end_column, None);
        while self.peek().kind == Kind::Colon2 {
            self.next();
            let next = self.peek();
            if next.kind == Kind::LBrace || next.text == "*" {
                return self.branch(&segments);
            }
            if !is_name(next) {
                return Err("Expected identifier or \"{\" after \"::\" in import".to_owned());
            }
            let segment = self.next();
            segments.push(segment.text);
            (end_line, end_column) = (segment.end_line, segment.end_column);
        }
        if self.peek().kind == Kind::Ident && self.peek().text == "as" {
            self.next();
            if !is_name(self.peek()) {
                return Err("Expected alias identifier after \"as\" in import".to_owned());
            }
            let token = self.next();
            alias = Some(token.text);
            (end_line, end_column) = (token.end_line, token.end_column);
        }
        self.leaves.push(Leaf {
            segments,
            alias,
            line: start.line,
            column: start.column,
            end_line,
            end_column,
        });
        Ok(())
    }
}
