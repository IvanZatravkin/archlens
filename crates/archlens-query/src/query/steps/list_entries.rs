use super::*;

pub(super) type Args = ValueQuery;
pub(super) const SPEC: Spec = VALUE_SPEC;

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    if arg.required().get("rust").is_some() {
        arg.check(|value| Kind::Shape(&[("rust", Kind::OneOf(&["mod"]))]).accepts(value))?;
        return Ok(Args::RustModules);
    }
    let name = arg
        .required()
        .as_str()
        .filter(|name| !is_blank(name))
        .ok_or_else(|| arg.error("Supply a top-level list name."))?;
    Ok(Args::Entries(name.into()))
}
