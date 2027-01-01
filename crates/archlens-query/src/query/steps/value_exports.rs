use super::*;

pub(super) type Args = ValueQuery;
pub(super) const SPEC: Spec = VALUE_SPEC;

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    arg.check(|value| Kind::Shape(&[("file", Kind::Text), ("name", Kind::Text)]).accepts(value))?;
    let file = arg
        .text("file")
        .filter(|path| {
            !path.contains(['\\', '\0'])
                && path.as_bytes().get(1) != Some(&b':')
                && !path.split('/').any(|s| matches!(s, "" | "." | ".."))
                && !is_blank(path)
        })
        .ok_or_else(|| arg.error("Supply a project-relative type file."))?;
    let name = arg
        .text("name")
        .filter(|name| !is_blank(name))
        .ok_or_else(|| arg.error("Supply a type export name."))?;
    Ok(Args::Exports { file, name })
}
