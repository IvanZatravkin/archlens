pub(super) enum EnvironmentIdentity<'a> {
    Symbol(&'a str),
    Syntax(&'a str),
}

pub(super) enum ProcedureKey<'a> {
    Module(&'a str),
    ClassFallback { file: &'a str, start: u32 },
    Initializer(&'a str),
    Callback { parent: &'a str, ordinal: usize },
}

pub(super) fn ast_key(file: &str, start: u32) -> String {
    format!("{file}:{start}")
}

pub(super) fn symbol_key(name: &str, declaration: Option<(&str, u32)>) -> String {
    match declaration {
        Some((file, start)) => format!("{file}|{start}|{name}"),
        None => format!("unbound:{name}"),
    }
}

pub(super) fn environment_key(context: &str, identity: EnvironmentIdentity<'_>) -> String {
    match identity {
        EnvironmentIdentity::Symbol(key) => format!("{context}|{key}"),
        EnvironmentIdentity::Syntax(key) => format!("{context}|syntax|{key}"),
    }
}

pub(super) fn procedure_key(key: ProcedureKey<'_>) -> String {
    match key {
        ProcedureKey::Module(file) => format!("{file}#file"),
        ProcedureKey::ClassFallback { file, start } => format!("{file}#class:{start}"),
        ProcedureKey::Initializer(class_id) => format!("{class_id}::initializer"),
        ProcedureKey::Callback { parent, ordinal } => format!("{parent}::callback{ordinal}"),
    }
}
