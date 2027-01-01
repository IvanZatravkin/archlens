//! @feature native-rust-engine-port

#[derive(Clone, Copy)]
pub(super) enum StackPolicy {
    Large,
    Current,
}

#[cfg(test)]
fn git_command(repo: &std::path::Path, args: &[&str]) -> std::process::Command {
    let mut command = std::process::Command::new("git");
    command.arg("-C").arg(repo).args(args);
    command
}

macro_rules! commands {
    ($( $variant:ident => ($name:literal, $module:ident); )+) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub enum Command {
            $($variant,)+
        }

        impl Command {
            pub const ALL: &'static [Self] = &[$(Self::$variant,)+];

            pub fn name(self) -> &'static str {
                match self {
                    $(Self::$variant => $name,)+
                }
            }

            pub fn help(self) -> String {
                match self {
                    $(Self::$variant => $module::help(),)+
                }
            }

            pub fn run(self, args: &[String]) -> Result<(), String> {
                match self {
                    $(Self::$variant => $module::run(args),)+
                }
            }

            pub fn needs_large_stack(self) -> bool {
                match self {
                    $(
                        Self::$variant => match $module::STACK_POLICY {
                            StackPolicy::Large => true,
                            StackPolicy::Current => false,
                        },
                    )+
                }
            }
        }

        pub fn find(name: &str) -> Option<Command> {
            match name {
                $($name => Some(Command::$variant),)+
                _ => None,
            }
        }

        pub fn overview() -> impl Iterator<Item = (Command, &'static str, String)> + 'static {
            Command::ALL
                .iter()
                .copied()
                .map(|command| (command, command.name(), command.help()))
        }
    };
}

mod diagram;
mod pictures;
mod query;
mod report;
mod review;
mod serve;
mod summaries;

commands! {
    Pictures => ("pictures", pictures);
    Summaries => ("summaries", summaries);
    Diagram => ("diagram", diagram);
    Report => ("report", report);
    Query => ("query", query);
    Review => ("review", review);
    Serve => ("serve", serve);
}

pub use report::{ExecuteReportOptions, ReportRun, execute_report_check_and_render};
