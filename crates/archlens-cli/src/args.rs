//! node:util `parseArgs` for string and boolean options, error texts included.

use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OptionKind {
    String,
    Boolean,
}

/// The options given; a repeated option keeps every value, and reading one gives the last.
#[derive(Debug, Default)]
pub struct ParsedArgs(HashMap<&'static str, Vec<String>>);

impl ParsedArgs {
    /// The value of a string option. It may be empty, which JavaScript callers often treat as absent.
    pub fn value(&self, name: &str) -> Option<&str> {
        self.values(name).last().map(String::as_str)
    }

    /// Every value of a repeatable option, in the order given.
    pub fn values(&self, name: &str) -> &[String] {
        self.0.get(name).map_or(&[], Vec::as_slice)
    }

    /// The value of a string option when it is present and not empty.
    pub fn non_empty(&self, name: &str) -> Option<&str> {
        self.value(name).filter(|v| !v.is_empty())
    }

    pub fn flag(&self, name: &str) -> bool {
        self.0.contains_key(name)
    }
}

fn positional(arg: &str) -> String {
    format!("Unexpected argument '{arg}'. This command does not take positional arguments")
}

pub fn parse_args(
    args: &[String],
    options: &[(&'static str, OptionKind)],
) -> Result<ParsedArgs, String> {
    let find = |name: &str| options.iter().find(|(option, _)| *option == name);
    let mut parsed = ParsedArgs::default();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        if arg == "--" {
            return match rest.next() {
                Some(next) => Err(positional(next)),
                None => Ok(parsed),
            };
        }
        let Some(long) = arg.strip_prefix("--").filter(|long| !long.is_empty()) else {
            // No option has a short form, so the first letter of `-abc` is already unknown.
            return Err(match arg.strip_prefix('-').and_then(|s| s.chars().next()) {
                Some(short) => format!("Unknown option '-{short}'"),
                None => positional(arg),
            });
        };
        // An `=` directly after the dashes belongs to the name.
        let inline = long
            .char_indices()
            .skip(1)
            .find(|&(_, c)| c == '=')
            .map(|(at, _)| (&long[..at], &long[at + 1..]));
        let name = inline.map_or(long, |(name, _)| name);
        let Some(&(option, kind)) = find(name) else {
            return Err(format!("Unknown option '--{name}'"));
        };
        let value = match (kind, inline) {
            (OptionKind::Boolean, None) => String::new(),
            (OptionKind::Boolean, Some(_)) => {
                return Err(format!("Option '--{name}' does not take an argument"));
            }
            (OptionKind::String, Some((_, value))) => value.to_string(),
            (OptionKind::String, None) => match rest.next() {
                None => return Err(format!("Option '--{name} <value>' argument missing")),
                Some(next) if next.len() > 1 && next.starts_with('-') => {
                    return Err(format!(
                        "Option '--{name}' argument is ambiguous.\nDid you forget to specify the option argument for '--{name}'?\nTo specify an option argument starting with a dash use '--{name}=-XYZ'."
                    ));
                }
                Some(next) => next.clone(),
            },
        };
        parsed.0.entry(option).or_default().push(value);
    }
    Ok(parsed)
}

/// `parseArgs` with `allowPositionals`: positionals are set aside and the rest goes to
/// [`parse_args`], whose unknown-option message gains the hint Node adds in this mode.
pub fn parse_args_with_positionals(
    args: &[String],
    options: &[(&'static str, OptionKind)],
) -> Result<(ParsedArgs, Vec<String>), String> {
    let mut flags = Vec::new();
    let mut positionals = Vec::new();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        if arg == "--" {
            positionals.extend(rest.cloned());
            break;
        }
        if arg == "-" || !arg.starts_with('-') {
            positionals.push(arg.clone());
            continue;
        }
        flags.push(arg.clone());
        let takes_next = options.iter().any(|(name, kind)| {
            *kind == OptionKind::String && arg.strip_prefix("--") == Some(*name)
        });
        if takes_next {
            flags.extend(rest.next().cloned());
        }
    }
    let parsed = parse_args(&flags, options).map_err(|message| {
        match message.strip_prefix("Unknown option '").and_then(|m| m.strip_suffix('\'')) {
            Some(name) => format!(
                "{message}. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"{name}\""
            ),
            None => message,
        }
    })?;
    Ok((parsed, positionals))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(args: &[&str]) -> Result<ParsedArgs, String> {
        let args: Vec<String> = args.iter().map(ToString::to_string).collect();
        parse_args(
            &args,
            &[
                ("report", OptionKind::String),
                ("help", OptionKind::Boolean),
            ],
        )
    }

    /// Texts and values are what Node 24 gives for the same arguments.
    #[test]
    fn errors_read_as_node_writes_them() {
        let cases: [(&[&str], &str); 7] = [
            (&["-xy"], "Unknown option '-x'"),
            (&["--x=1"], "Unknown option '--x'"),
            (&["--=a"], "Unknown option '--=a'"),
            (&["--help="], "Option '--help' does not take an argument"),
            (&["--report"], "Option '--report <value>' argument missing"),
            (
                &["--", "a"],
                "Unexpected argument 'a'. This command does not take positional arguments",
            ),
            (
                &["-"],
                "Unexpected argument '-'. This command does not take positional arguments",
            ),
        ];
        for (args, expected) in cases {
            assert_eq!(run(args).unwrap_err(), expected, "{args:?}");
        }
        assert!(
            run(&["--report", "--help"])
                .unwrap_err()
                .starts_with("Option '--report' argument is ambiguous.\n")
        );
    }

    #[test]
    fn positionals_are_kept_apart_from_option_values() {
        let args: Vec<String> = ["check", "--report", "-", "--help", "--", "--x"]
            .map(String::from)
            .to_vec();
        let (parsed, positionals) = parse_args_with_positionals(
            &args,
            &[
                ("report", OptionKind::String),
                ("help", OptionKind::Boolean),
            ],
        )
        .unwrap();
        assert_eq!(positionals, ["check", "--x"]);
        assert_eq!(parsed.value("report"), Some("-"));
    }

    #[test]
    fn last_value_wins_and_a_lone_dash_is_a_value() {
        let parsed = run(&["--report=-a", "--report", "-"]).unwrap();
        assert_eq!(parsed.value("report"), Some("-"));
        assert_eq!(parsed.values("report"), ["-a", "-"]);
    }
}
