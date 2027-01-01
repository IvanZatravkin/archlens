use tsrs_ast::{Kind, SourceFile};
use tsrs_core::{LanguageVariant, P};

use crate::scanner::with_scanner;
use archlens_types::ts::TsProgramInput;

use super::TsProgramError;

/// Maximum `(`, `[`, `{` (and template `${`) nesting depth before refusing a file prior to parsing.
const MAX_BRACKET_DEPTH: usize = 4_096;
/// Maximum real syntax tree depth before refusing a file so later binder/checker passes cannot overflow.
const MAX_AST_DEPTH: usize = 8_192;

fn is_jsx_file(rel: &str) -> bool {
    let lower = rel.to_ascii_lowercase();
    [".tsx", ".jsx", ".mjsx", ".cjsx", ".mtsx", ".ctsx"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

fn can_precede_regex(kind: Kind) -> bool {
    matches!(
        kind,
        Kind::OpenParenToken
            | Kind::OpenBracketToken
            | Kind::OpenBraceToken
            | Kind::CommaToken
            | Kind::SemicolonToken
            | Kind::ColonToken
            | Kind::QuestionToken
            | Kind::EqualsToken
            | Kind::PlusEqualsToken
            | Kind::MinusEqualsToken
            | Kind::AsteriskEqualsToken
            | Kind::AsteriskAsteriskEqualsToken
            | Kind::SlashEqualsToken
            | Kind::PercentEqualsToken
            | Kind::LessThanLessThanEqualsToken
            | Kind::GreaterThanGreaterThanEqualsToken
            | Kind::GreaterThanGreaterThanGreaterThanEqualsToken
            | Kind::AmpersandEqualsToken
            | Kind::BarEqualsToken
            | Kind::BarBarEqualsToken
            | Kind::AmpersandAmpersandEqualsToken
            | Kind::QuestionQuestionEqualsToken
            | Kind::CaretEqualsToken
            | Kind::ExclamationToken
            | Kind::TildeToken
            | Kind::PlusToken
            | Kind::MinusToken
            | Kind::AsteriskToken
            | Kind::AsteriskAsteriskToken
            | Kind::SlashToken
            | Kind::PercentToken
            | Kind::AmpersandToken
            | Kind::BarToken
            | Kind::CaretToken
            | Kind::AmpersandAmpersandToken
            | Kind::BarBarToken
            | Kind::QuestionQuestionToken
            | Kind::LessThanToken
            | Kind::GreaterThanToken
            | Kind::LessThanEqualsToken
            | Kind::GreaterThanEqualsToken
            | Kind::EqualsEqualsToken
            | Kind::ExclamationEqualsToken
            | Kind::EqualsEqualsEqualsToken
            | Kind::ExclamationEqualsEqualsToken
            | Kind::EqualsGreaterThanToken
            | Kind::DotDotDotToken
            | Kind::ReturnKeyword
            | Kind::ThrowKeyword
            | Kind::CaseKeyword
            | Kind::DeleteKeyword
            | Kind::VoidKeyword
            | Kind::TypeOfKeyword
            | Kind::InKeyword
            | Kind::InstanceOfKeyword
            | Kind::NewKeyword
            | Kind::OfKeyword
            | Kind::AwaitKeyword
            | Kind::YieldKeyword
            | Kind::ElseKeyword
            | Kind::DoKeyword
            | Kind::TemplateHead
            | Kind::TemplateMiddle
    )
}

pub(crate) fn check_syntax_depth(rel: &str, text: &str) -> Result<(), TsProgramError> {
    let is_jsx = is_jsx_file(rel);
    let variant = is_jsx.then_some(LanguageVariant::JSX);
    with_scanner(text, variant, |scanner| {
        let mut braces: Vec<bool> = Vec::new();
        let mut bracket_depth: usize = 0;
        let mut prev: Option<Kind> = None;

        loop {
            let mut kind = scanner.scan();
            if kind == Kind::EndOfFile {
                break;
            }
            let start = scanner.token_start();
            if matches!(kind, Kind::SlashToken | Kind::SlashEqualsToken)
                && prev.is_none_or(can_precede_regex)
            {
                kind = scanner.re_scan_slash_token(false);
            }
            if kind == Kind::CloseBraceToken && braces.pop() == Some(true) {
                bracket_depth = bracket_depth.saturating_sub(1);
                kind = scanner.re_scan_template_token(false);
            }
            if kind == Kind::PrivateIdentifier && scanner.token_end() == start {
                kind = scanner.re_scan_hash_token();
            }

            match kind {
                Kind::OpenBraceToken => {
                    braces.push(false);
                    bracket_depth += 1;
                }
                Kind::TemplateHead | Kind::TemplateMiddle => {
                    braces.push(true);
                    bracket_depth += 1;
                }
                Kind::OpenParenToken | Kind::OpenBracketToken => {
                    bracket_depth += 1;
                }
                Kind::CloseBraceToken | Kind::CloseParenToken | Kind::CloseBracketToken => {
                    bracket_depth = bracket_depth.saturating_sub(1);
                }
                _ => {}
            }

            if bracket_depth > MAX_BRACKET_DEPTH {
                return Err(TsProgramError::InvalidConfig(format!(
                    "Source nesting limit exceeded in {rel}: nesting depth exceeds {MAX_BRACKET_DEPTH}."
                )));
            }
            prev = Some(kind);
        }
        Ok(())
    })
}

pub(super) fn is_code_file(rel: &str) -> bool {
    let lower = rel.to_ascii_lowercase();
    [".ts", ".tsx", ".cts", ".mts", ".js", ".jsx", ".mjs", ".cjs"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

pub(super) fn check_input_syntax(input: &TsProgramInput) -> Result<(), TsProgramError> {
    for (rel, text) in &input.files {
        if is_code_file(rel) {
            check_syntax_depth(rel, text)?;
        }
    }
    Ok(())
}

/// Measures a parsed file's AST depth iteratively and rejects trees deeper than [`MAX_AST_DEPTH`].
pub(crate) fn check_ast_depth(rel: &str, sf: P<SourceFile>) -> Result<usize, TsProgramError> {
    let mut stack: Vec<(P<tsrs_ast::Node>, usize)> = vec![(sf.as_node(), 1)];
    let mut max_depth = 1usize;
    while let Some((node, depth)) = stack.pop() {
        if depth > max_depth {
            max_depth = depth;
        }
        if depth > MAX_AST_DEPTH {
            return Err(TsProgramError::InvalidConfig(format!(
                "Source nesting limit exceeded in {rel}: syntax tree depth exceeds {MAX_AST_DEPTH}."
            )));
        }
        let next = depth + 1;
        node.for_each_child_static(&mut |child| {
            stack.push((child, next));
            false
        });
    }
    Ok(max_depth)
}
