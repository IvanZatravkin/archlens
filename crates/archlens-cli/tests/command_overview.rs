use std::process::Command as ProcessCommand;

use archlens_cli::commands::{self, Command};

#[test]
fn command_overview_lookup_and_help_follow_the_registry() {
    let overview: Vec<_> = commands::overview().collect();
    assert_eq!(overview.len(), Command::ALL.len());

    for (index, command) in Command::ALL.iter().enumerate() {
        let (listed, name, help) = &overview[index];
        assert_eq!(*listed, *command);
        assert_eq!(*name, command.name());
        assert_eq!(commands::find(name), Some(*command));
        assert_eq!(help, &command.help());

        let output = ProcessCommand::new(env!("CARGO_BIN_EXE_archlens"))
            .args([*name, "--help"])
            .output()
            .expect("run command help");
        assert!(output.status.success(), "{name}");
        assert!(output.stderr.is_empty(), "{name}");
        assert_eq!(output.stdout, format!("{help}\n").as_bytes(), "{name}");
    }

    for args in [&[][..], &["__unknown_command__"][..]] {
        let output = ProcessCommand::new(env!("CARGO_BIN_EXE_archlens"))
            .args(args)
            .output()
            .expect("run command miss");
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        assert_eq!(output.stderr, b"Usage: archlens <command> [options]\n");
    }
}
