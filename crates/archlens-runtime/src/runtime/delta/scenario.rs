use archlens_core::js::{is_js_space, js_trim};

const FLAGS_WITH_PATH_ARG: [&str; 6] = [
    "--out",
    "--repo",
    "--dist",
    "--bundle-dir",
    "--playwright",
    "--source-root",
];

fn norm_path_token(raw: &str) -> String {
    raw.replace('\\', "/").trim_end_matches('/').to_string()
}

fn should_strip_flag_path(
    flag: &str,
    arg: &str,
    is_browser_wrapper: bool,
    norm_strip: &[String],
    norm_source_root: &str,
) -> bool {
    if arg.is_empty() {
        return false;
    }
    if is_browser_wrapper {
        return true;
    }
    let norm_arg = norm_path_token(arg);
    norm_strip.contains(&norm_arg)
        || ((flag == "--repo" || flag == "--source-root")
            && !norm_source_root.is_empty()
            && norm_arg == norm_source_root)
}

fn is_program(token: Option<&&str>, names: &[&str]) -> bool {
    let token = norm_path_token(token.copied().unwrap_or("")).to_ascii_lowercase();
    let name = token.rsplit('/').next().unwrap_or("");
    names.contains(&name)
}

// @topic source-map-runtime
/// Normalizes a capture command string so equivalent runs across different output directories or
/// worktrees compare equal while genuine scenario differences differ.
pub fn normalize_scenario_command(
    command: &str,
    strip_paths: &[String],
    has_browser_capture_evidence: bool,
    source_root: Option<&str>,
) -> String {
    let tokens: Vec<&str> = command
        .split(is_js_space)
        .filter(|t| !t.is_empty())
        .collect();
    let norm_strip: Vec<String> = strip_paths
        .iter()
        .map(|p| norm_path_token(p))
        .filter(|p| !p.is_empty())
        .collect();
    let norm_source_root = source_root.map(norm_path_token).unwrap_or_default();
    let is_browser_wrapper = is_program(tokens.first(), &["node", "node.exe"])
        && has_browser_capture_evidence
        && is_program(tokens.get(1), &["browser-probe.cjs"]);
    let strips = |flag: &str, arg: &str| {
        should_strip_flag_path(
            flag,
            arg,
            is_browser_wrapper,
            &norm_strip,
            &norm_source_root,
        )
    };
    let mut out: Vec<String> = Vec::new();

    let mut rest = tokens.iter().copied();
    while let Some(token) = rest.next() {
        if FLAGS_WITH_PATH_ARG.contains(&token) {
            match rest.next() {
                Some(arg) if strips(token, arg) => {}
                Some(arg) => out.extend([token.to_string(), norm_path_token(arg)]),
                None => out.push(token.to_string()),
            }
            continue;
        }
        if let Some((flag, arg)) = token.split_once('=')
            && FLAGS_WITH_PATH_ARG.contains(&flag)
        {
            if !strips(flag, arg) {
                out.push(format!("{flag}={}", norm_path_token(arg)));
            }
            continue;
        }
        let normalized = norm_path_token(token);
        out.push(if norm_strip.contains(&normalized) {
            "<path>".to_string()
        } else {
            normalized
        });
    }
    out.join(" ")
}

fn trimmed(value: Option<&str>) -> Option<&str> {
    value.map(js_trim).filter(|s| !s.is_empty())
}

// @topic source-map-runtime
pub struct ScenarioCommandInput<'a> {
    pub command: Option<&'a str>,
    pub strip_paths: &'a [String],
    pub chrome_version: Option<&'a str>,
    pub source_root: Option<&'a str>,
}

// @topic source-map-runtime
pub fn compare_scenario_commands(
    base: ScenarioCommandInput<'_>,
    head: ScenarioCommandInput<'_>,
) -> &'static str {
    let (Some(base_command), Some(head_command)) = (trimmed(base.command), trimmed(head.command))
    else {
        return "unchecked";
    };
    let browser = trimmed(base.chrome_version).is_some() && trimmed(head.chrome_version).is_some();
    let base_command =
        normalize_scenario_command(base_command, base.strip_paths, browser, base.source_root);
    let head_command =
        normalize_scenario_command(head_command, head.strip_paths, browser, head.source_root);
    if base_command == head_command {
        "matched"
    } else {
        "mismatch"
    }
}
