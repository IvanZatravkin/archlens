use super::{AstNode, MAX_EXTGLOB_DEPTH, Part, Tree, over_copy_budget};

fn is_extglob(c: char) -> bool {
    matches!(c, '!' | '?' | '+' | '*' | '@')
}

/// The extglobs whose alternatives may move into a parent of kind `parent`: `plain` as they are,
/// `spaced` with an added empty alternative.
fn adoptable(parent: char) -> (&'static str, &'static str) {
    match parent {
        '!' => ("@", "?"),
        '?' => ("?@", ""),
        '@' => ("@", "?"),
        '*' => ("*+?@", ""),
        _ => ("+@", "?*"),
    }
}

/// The kind a parent takes over from its only extglob child.
fn usurped(parent: char, child: char) -> Option<char> {
    match (parent, child) {
        ('!', '!') => Some('@'),
        ('?', '*' | '+') | ('+', '?' | '*') => Some('*'),
        ('@', child) => Some(child),
        _ => None,
    }
}

/// Whether the `[` at `open` still holds the character at `i`.
#[derive(Default)]
struct Class {
    open: Option<usize>,
    negated: bool,
}

impl Class {
    /// Consumes `c` when it opens or continues a class.
    fn takes(&mut self, c: char, i: usize) -> bool {
        match self.open {
            Some(open) => {
                if i == open + 1 {
                    self.negated |= c == '^' || c == '!';
                } else if c == ']' && !(i == open + 2 && self.negated) {
                    self.open = None;
                }
                true
            }
            None if c == '[' => {
                *self = Class {
                    open: Some(i),
                    negated: false,
                };
                true
            }
            None => false,
        }
    }
}

impl Tree {
    pub(in crate::glob_set) fn parse(part: &str) -> Self {
        let mut tree = Tree {
            nodes: Vec::new(),
            negations: Vec::new(),
            filled: false,
            unicode: false,
            refused: None,
        };
        let root = tree.add(None, None);
        let chars: Vec<char> = part.chars().collect();
        tree.parse_sequence(&chars, root);
        tree
    }

    fn add(&mut self, kind: Option<char>, parent: Option<usize>) -> usize {
        let id = self.nodes.len();
        if kind == Some('!') && !self.filled {
            self.negations.push(id);
        }
        self.nodes.push(AstNode {
            kind,
            parts: Vec::new(),
            parent,
            parent_index: parent.map_or(0, |p| self.nodes[p].parts.len()),
            empty: false,
            magic: kind.is_some(),
        });
        id
    }

    fn push(&mut self, node: usize, part: Part) {
        if !matches!(&part, Part::Text(text) if text.is_empty()) {
            self.nodes[node].parts.push(part);
        }
    }

    fn push_text(&mut self, node: usize, text: &mut String) {
        self.push(node, Part::Text(std::mem::take(text)));
    }

    fn parse_sequence(&mut self, chars: &[char], root: usize) {
        let (mut i, mut escaping, mut class) = (0, false, Class::default());
        let mut text = String::new();
        while i < chars.len() {
            let c = chars[i];
            i += 1;
            if escaping || c == '\\' {
                escaping = !escaping;
                text.push(c);
            } else if class.takes(c, i - 1) {
                text.push(c);
            } else if is_extglob(c) && chars.get(i) == Some(&'(') {
                self.push_text(root, &mut text);
                let child = self.add(Some(c), Some(root));
                i = self.parse_extglob(chars, i, child, 1);
                self.push(root, Part::Node(child));
            } else {
                text.push(c);
            }
        }
        self.push_text(root, &mut text);
    }

    /// `open` is the index of the `(`; returns the index after the `)`.
    fn parse_extglob(&mut self, chars: &[char], open: usize, node: usize, depth: usize) -> usize {
        let (mut i, mut escaping, mut class) = (open + 1, false, Class::default());
        let kind = self.nodes[node].kind.unwrap_or('@');
        let mut alternative = self.add(None, Some(node));
        let mut alternatives = Vec::new();
        let mut text = String::new();
        while i < chars.len() {
            let c = chars[i];
            i += 1;
            if escaping || c == '\\' {
                escaping = !escaping;
                text.push(c);
                continue;
            }
            if class.takes(c, i - 1) {
                text.push(c);
                continue;
            }
            let (plain, spaced) = adoptable(kind);
            let adopts = plain.contains(c) || spaced.contains(c);
            if is_extglob(c) && chars.get(i) == Some(&'(') && (depth <= MAX_EXTGLOB_DEPTH || adopts)
            {
                self.push_text(alternative, &mut text);
                let child = self.add(Some(c), Some(alternative));
                self.push(alternative, Part::Node(child));
                i = self.parse_extglob(chars, i, child, depth + usize::from(!adopts));
            } else if c == '|' {
                self.push_text(alternative, &mut text);
                alternatives.push(alternative);
                alternative = self.add(None, Some(node));
            } else if c == ')' {
                self.nodes[node].empty |= text.is_empty();
                self.push_text(alternative, &mut text);
                alternatives.push(alternative);
                for alternative in alternatives {
                    self.push(node, Part::Node(alternative));
                }
                return i;
            } else {
                text.push(c);
            }
        }
        // No `)`: the rest of the segment is literal text.
        let rest: String = chars[open - 1..].iter().collect();
        let node = &mut self.nodes[node];
        node.kind = None;
        node.magic = false;
        node.parts = vec![Part::Text(rest)];
        i
    }
    fn flatten(&mut self, node: usize) {
        let Some(mut kind) = self.nodes[node].kind else {
            for i in 0..self.nodes[node].parts.len() {
                if let Some(child) = self.child(node, i) {
                    self.flatten(child);
                }
            }
            return;
        };
        for _ in 0..10 {
            let mut done = true;
            let mut i = 0;
            while i < self.nodes[node].parts.len() {
                let index = i;
                i += 1;
                let Some(child) = self.child(node, index) else {
                    continue;
                };
                self.flatten(child);
                let only = &self.nodes[child];
                if only.kind.is_some() || only.parts.len() != 1 {
                    continue;
                }
                let Some(inner) = self.child(child, 0) else {
                    continue;
                };
                let Some(inner_kind) = self.nodes[inner].kind else {
                    continue;
                };
                let (plain, spaced) = adoptable(kind);
                if plain.contains(inner_kind) {
                    self.adopt(node, inner, index);
                    done = false;
                } else if spaced.contains(inner_kind) {
                    let blank = self.add(None, Some(inner));
                    self.nodes[blank].parts.push(Part::Text(String::new()));
                    self.push(inner, Part::Node(blank));
                    self.adopt(node, inner, index);
                    done = false;
                } else if self.nodes[node].parts.len() == 1
                    && let Some(new_kind) = usurped(kind, inner_kind)
                {
                    let parts = self.nodes[inner].parts.clone();
                    self.reparent(node, &parts);
                    let node = &mut self.nodes[node];
                    node.parts = parts;
                    node.kind = Some(new_kind);
                    node.empty = false;
                    kind = new_kind;
                    done = false;
                }
            }
            if done {
                break;
            }
        }
    }

    fn reparent(&mut self, parent: usize, parts: &[Part]) {
        for part in parts {
            if let Part::Node(id) = part {
                self.nodes[*id].parent = Some(parent);
            }
        }
    }

    fn adopt(&mut self, node: usize, inner: usize, index: usize) {
        let parts = self.nodes[inner].parts.clone();
        self.reparent(node, &parts);
        self.nodes[node].parts.splice(index..=index, parts);
    }

    /// Takes one from `copies` for every part; fails before a copy beyond it is made.
    fn copy_into(&mut self, target: usize, part: &Part, copies: &mut usize) -> Result<(), String> {
        *copies = copies.checked_sub(1).ok_or_else(over_copy_budget)?;
        match part {
            Part::Text(_) => self.push(target, part.clone()),
            Part::Node(id) => {
                let copy = self.add(self.nodes[*id].kind, Some(target));
                for part in self.nodes[*id].parts.clone() {
                    self.copy_into(copy, &part, copies)?;
                }
                self.push(target, Part::Node(copy));
            }
        }
        Ok(())
    }

    /// Appends what follows each `!(…)` to each of its alternatives: the negation covers the tail.
    fn fill_negations(&mut self, copies: &mut usize) -> Result<(), String> {
        self.filled = true;
        while let Some(negation) = self.negations.pop() {
            if self.nodes[negation].kind != Some('!') {
                continue;
            }
            let mut at = negation;
            while let Some(parent) = self.nodes[at].parent {
                let mut i = self.nodes[at].parent_index + 1;
                while self.nodes[parent].kind.is_none() && i < self.nodes[parent].parts.len() {
                    let tail = self.nodes[parent].parts[i].clone();
                    for part in self.nodes[negation].parts.clone() {
                        if let Part::Node(alternative) = part {
                            self.copy_into(alternative, &tail, copies)?;
                        }
                    }
                    i += 1;
                }
                at = parent;
            }
        }
        Ok(())
    }
    pub(super) fn normalize(&mut self, copies: &mut usize) -> Result<(), String> {
        self.flatten(0);
        self.fill_negations(copies)
    }
}
