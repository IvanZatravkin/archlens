use std::collections::HashMap;

use super::lexer::{Kind, Leaf, Statement};

const TOP_KEYWORDS: [&str; 10] = [
    "fn",
    "struct",
    "const",
    "var",
    "alias",
    "override",
    "enable",
    "requires",
    "diagnostic",
    "import",
];

pub(super) enum Item<'a> {
    Leaf {
        leaf: Leaf<'a>,
        statement: (u32, u32),
    },
    Malformed {
        statement: (u32, u32),
        end: (u32, u32),
        specifier: String,
        detail: String,
    },
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Use {
    Unused,
    Item,
    Module,
}

pub(super) fn scan_imports(source: &str) -> (Vec<Item<'_>>, HashMap<&str, Use>) {
    let mut statement = Statement::new(source);
    let mut items = Vec::new();
    let mut uses: HashMap<&str, Use> = HashMap::new();
    let mut depth = 0u32;
    let mut after_separator = false;
    while statement.peek().kind() != Kind::Eof {
        let first = statement.top_level_next();
        if first.kind() == Kind::Ident
            && !after_separator
            && uses
                .get(first.text())
                .is_some_and(|used| *used != Use::Module)
        {
            let used = if statement.peek().kind() == Kind::Colon2 {
                Use::Module
            } else {
                Use::Item
            };
            uses.insert(first.text(), used);
        }
        after_separator = first.kind() == Kind::Colon2;
        match first.kind() {
            Kind::LBrace => {
                depth += 1;
                continue;
            }
            Kind::RBrace => {
                depth = depth.saturating_sub(1);
                continue;
            }
            _ => {}
        }
        if depth != 0 || first.kind() != Kind::Ident || first.text() != "import" {
            continue;
        }
        statement.begin_import(first);
        let mut result = statement.branch(&[]);
        if result.is_ok() && statement.peek().kind() != Kind::Semi {
            result = Err("Expected \";\" at end of import declaration".to_owned());
        }
        let at = (first.line(), first.column());
        match result {
            Ok(()) => {
                statement.next();
                for leaf in statement.leaves() {
                    uses.insert(leaf.local_name(), Use::Unused);
                    items.push(Item::Leaf {
                        leaf,
                        statement: at,
                    });
                }
            }
            Err(detail) => {
                loop {
                    let token = statement.peek();
                    match token.kind() {
                        Kind::Eof => break,
                        Kind::Semi => {
                            statement.next();
                            break;
                        }
                        Kind::At | Kind::RBrace => break,
                        Kind::Ident if TOP_KEYWORDS.contains(&token.text()) => break,
                        _ => {
                            statement.next();
                        }
                    }
                }
                let specifier = statement.raw_specifier();
                items.push(Item::Malformed {
                    statement: at,
                    end: statement.end(),
                    specifier: if specifier.is_empty() {
                        "import".to_owned()
                    } else {
                        specifier
                    },
                    detail,
                });
            }
        }
    }
    (items, uses)
}
