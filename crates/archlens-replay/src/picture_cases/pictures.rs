#[cfg(any(
    feature = "pictures-facts",
    feature = "pictures-encode",
    feature = "pictures-render",
    feature = "pictures-verify",
))]
use super::outcome::Fail;
#[cfg(any(
    feature = "pictures-facts",
    feature = "pictures-font",
    feature = "pictures-encode",
    feature = "pictures-render",
    feature = "pictures-verify",
))]
use super::outcome::Outcome;
#[cfg(any(
    feature = "pictures-facts",
    feature = "pictures-font",
    feature = "pictures-encode",
    feature = "pictures-render",
    feature = "pictures-verify",
))]
use serde_json::Value;
#[cfg(feature = "pictures-facts")]
pub(super) fn pictures_facts(
    name: &str,
    a: &mut [Value],
    warm: &[(String, Option<u32>)],
) -> Option<Outcome> {
    use super::read::{arg, out};
    use archlens_core::ReviewViewsData;
    use archlens_core::connectors::model::{ConnectorResult, CoverageInput};
    use archlens_pictures::facts::{cmp_ci, cmp_str};
    use archlens_pictures::model::CoverageSource;
    use archlens_pictures::views::types::{CLUSTER_CUTOFF, CoverageOptions, LinkChangesOptions};
    use archlens_pictures::views::{
        build_co_change_facts, build_coverage_facts, build_link_changes_facts,
        build_quiet_changes_facts, optimal_leaf_order_cluster,
    };
    let report = name
        .starts_with("build")
        .then(|| super::read::owned::<ReviewViewsData>(a, 0));
    let report = || report.expect("a function that takes a report");
    let option = |i: usize, key: &str| a.get(i).and_then(|o| o[key].as_bool()).unwrap_or(false);
    let run = || -> Outcome {
        match name {
            "cmpStr" => out(cmp_str(&arg::<String>(a, 0)?, &arg::<String>(a, 1)?) as i8),
            "cmpCi" => out(cmp_ci(&arg::<String>(a, 0)?, &arg::<String>(a, 1)?) as i8),
            "optimalLeafOrderCluster" => out(optimal_leaf_order_cluster(
                &arg::<Vec<String>>(a, 0)?,
                &arg::<Vec<Vec<f64>>>(a, 1)?,
                arg::<Option<f64>>(a, 2)?.unwrap_or(CLUSTER_CUTOFF),
            )),
            "buildLinkChangesFacts" => {
                let data = report()?;
                let options = LinkChangesOptions {
                    all_folders: option(1, "allFolders"),
                };
                out(build_link_changes_facts(
                    &data,
                    options,
                    &super::workspace::warmed(&data, warm),
                ))
            }
            "buildQuietChangesFacts" => {
                let data = report()?;
                out(build_quiet_changes_facts(
                    &data,
                    &super::workspace::warmed(&data, warm),
                )?)
            }
            "buildCoChangeFacts" => {
                let data = report()?;
                out(build_co_change_facts(
                    &data,
                    &super::workspace::warmed(&data, warm),
                )?)
            }
            "buildCoverageFacts" => {
                let data = report()?;
                let wrapped = a.get(1).is_some_and(|v| v.get("checks").is_some());
                let result: Option<ConnectorResult<CoverageInput>> =
                    if wrapped { arg(a, 1)? } else { None };
                let input: Option<CoverageInput> = if wrapped { None } else { arg(a, 1)? };
                let source = result
                    .as_ref()
                    .map(CoverageSource::Result)
                    .or(input.as_ref().map(CoverageSource::Input));
                let options = CoverageOptions {
                    allow_revision_mismatch: option(2, "allowRevisionMismatch"),
                };
                out(build_coverage_facts(
                    &data,
                    source,
                    options,
                    &super::workspace::warmed(&data, warm),
                )?)
            }
            _ => Err(Fail::Harness("unknown".into())),
        }
    };
    [
        "cmpStr",
        "cmpCi",
        "optimalLeafOrderCluster",
        "buildLinkChangesFacts",
        "buildQuietChangesFacts",
        "buildCoChangeFacts",
        "buildCoverageFacts",
    ]
    .contains(&name)
    .then(run)
}

#[cfg(feature = "pictures-font")]
pub(super) fn pictures_font(name: &str, a: &[Value]) -> Option<Outcome> {
    use archlens_pictures::font::measure_text;
    (name == "measureText").then(|| {
        super::read::out(measure_text(
            &super::read::arg::<String>(a, 0)?,
            super::read::arg::<Option<f64>>(a, 1)?.unwrap_or(13.0),
        ))
    })
}

#[cfg(feature = "pictures-encode")]
pub(super) fn pictures_encode(name: &str, a: &[Value]) -> Option<Outcome> {
    use super::read::{arg, out};
    use archlens_pictures::encode::{RUNTIME_TOP_FOLDERS, RUNTIME_TOP_ROUTES, decide_picture_mode};
    use archlens_pictures::views::{
        encode_co_change_cards, encode_co_change_text, encode_coverage_cards, encode_coverage_text,
        encode_link_changes_cards, encode_link_changes_text, encode_quiet_changes_cards,
        encode_quiet_changes_text, encode_runtime_delta_cards, encode_runtime_delta_text,
        encode_runtime_routes_cards, encode_runtime_routes_text, select_runtime_delta_rows,
        unit_sites,
    };
    let text = || arg::<String>(a, 0);
    let routes = || arg::<Option<usize>>(a, 1).map(|n| n.unwrap_or(RUNTIME_TOP_ROUTES));
    let folders = || arg::<Option<usize>>(a, 2).map(|n| n.unwrap_or(RUNTIME_TOP_FOLDERS));
    let run = || -> Outcome {
        match name {
            "decidePictureMode" => out(decide_picture_mode(
                &text()?,
                match arg(a, 1)? {
                    Some(mode) => mode,
                    None => archlens_pictures::model::GateMode::Auto,
                },
                arg::<Option<bool>>(a, 2)?.unwrap_or(true),
            )),
            "unitSites" => out(unit_sites(&arg(a, 0)?)),
            "encodeLinkChangesText" => out(encode_link_changes_text(&arg(a, 0)?)),
            "encodeLinkChangesCards" => out(encode_link_changes_cards(&arg(a, 0)?)),
            "encodeQuietChangesText" => out(encode_quiet_changes_text(&arg(a, 0)?)),
            "encodeQuietChangesCards" => out(encode_quiet_changes_cards(&arg(a, 0)?)),
            "encodeCoverageText" => out(encode_coverage_text(&arg(a, 0)?)),
            "encodeCoverageCards" => out(encode_coverage_cards(&arg(a, 0)?)),
            "encodeCoChangeText" => out(encode_co_change_text(&arg(a, 0)?)),
            "encodeCoChangeCards" => out(encode_co_change_cards(&arg(a, 0)?)),
            "encodeRuntimeRoutesText" => out(encode_runtime_routes_text(
                &arg(a, 0)?,
                routes()?,
                folders()?,
            )),
            "encodeRuntimeRoutesCards" => out(encode_runtime_routes_cards(&arg(a, 0)?)),
            "selectRuntimeDeltaRows" => {
                let facts = arg(a, 0)?;
                let rows = select_runtime_delta_rows(&facts, routes()?, folders()?);
                out(serde_json::json!({ "routes": rows.routes, "folders": rows.folders }))
            }
            "encodeRuntimeDeltaText" => out(encode_runtime_delta_text(
                &arg(a, 0)?,
                routes()?,
                folders()?,
            )),
            "encodeRuntimeDeltaCards" => out(encode_runtime_delta_cards(&arg(a, 0)?)),
            _ => Err(Fail::Harness("unknown".into())),
        }
    };
    [
        "decidePictureMode",
        "unitSites",
        "encodeLinkChangesText",
        "encodeLinkChangesCards",
        "encodeQuietChangesText",
        "encodeQuietChangesCards",
        "encodeCoverageText",
        "encodeCoverageCards",
        "encodeCoChangeText",
        "encodeCoChangeCards",
        "encodeRuntimeRoutesText",
        "encodeRuntimeRoutesCards",
        "selectRuntimeDeltaRows",
        "encodeRuntimeDeltaText",
        "encodeRuntimeDeltaCards",
    ]
    .contains(&name)
    .then(run)
}

#[cfg(feature = "pictures-render")]
pub(super) fn pictures_render(name: &str, a: &[Value]) -> Option<Outcome> {
    use super::read::{arg, out};
    use archlens_pictures::views::{
        render_co_change_matrix, render_coverage_board, render_link_changes_butterfly,
        render_quiet_changes_board, render_quiet_changes_treemap, render_view_picture,
        require_view, squarify,
    };
    let run = || -> Outcome {
        match name {
            "renderLinkChangesButterfly" => out(render_link_changes_butterfly(&arg(a, 0)?).picture),
            "renderQuietChangesBoard" => out(render_quiet_changes_board(&arg(a, 0)?).picture),
            "renderQuietChangesTreemap" => out(render_quiet_changes_treemap(&arg(a, 0)?)?.picture),
            "renderCoverageBoard" => out(render_coverage_board(&arg(a, 0)?).picture),
            "renderCoChangeMatrix" => out(render_co_change_matrix(&arg(a, 0)?)?.picture),
            "squarify" => {
                let items: Vec<(String, f64)> = arg(a, 0)?;
                let items: Vec<(&str, f64)> =
                    items.iter().map(|(name, w)| (name.as_str(), *w)).collect();
                out(squarify(
                    &items,
                    arg(a, 1)?,
                    arg(a, 2)?,
                    arg(a, 3)?,
                    arg(a, 4)?,
                ))
            }
            "renderViewPicture" => {
                let view = arg::<String>(a, 0)?;
                let facts = require_view(&view)?
                    .decode_facts(a.get(1).unwrap_or(&Value::Null))
                    .map_err(|e| Fail::Harness(format!("argument 1: {e}")))?;
                let technique = arg::<Option<String>>(a, 2)?;
                out(render_view_picture(&view, &facts, technique.as_deref())?.picture)
            }
            _ => Err(Fail::Harness("unknown".into())),
        }
    };
    [
        "renderLinkChangesButterfly",
        "renderQuietChangesBoard",
        "renderQuietChangesTreemap",
        "renderCoverageBoard",
        "renderCoChangeMatrix",
        "squarify",
        "renderViewPicture",
    ]
    .contains(&name)
    .then(run)
}

#[cfg(feature = "pictures-verify")]
pub(super) fn pictures_verify(name: &str, a: &[Value]) -> Option<Outcome> {
    use super::read::{arg, field};
    use archlens_pictures::model::PictureRenderResult;
    use archlens_pictures::verify::{PngSize, read_png_dimensions, verify_picture_sidecar};
    use archlens_pictures::views::{
        verify_co_change, verify_coverage, verify_link_changes, verify_quiet_changes,
        verify_runtime_delta, verify_runtime_routes,
    };
    let size = |i: usize| -> Result<Option<PngSize>, Fail> {
        match a.get(i).filter(|v| !v.is_null()) {
            None => Ok(None),
            Some(v) => Ok(Some(PngSize {
                width: field(v, "width")?,
                height: field(v, "height")?,
            })),
        }
    };
    let done = |result: Result<(), String>| -> Outcome {
        result?;
        Ok(Value::Null.into())
    };
    let picture = || arg::<Option<PictureRenderResult>>(a, 3);
    let routes = || {
        arg::<Option<usize>>(a, 4)
            .map(|n| n.unwrap_or(archlens_pictures::encode::RUNTIME_TOP_ROUTES))
    };
    let folders = || {
        arg::<Option<usize>>(a, 5)
            .map(|n| n.unwrap_or(archlens_pictures::encode::RUNTIME_TOP_FOLDERS))
    };
    let run = || -> Outcome {
        macro_rules! view {
            ($verify:ident) => {
                done($verify(
                    &arg(a, 0)?,
                    &arg::<String>(a, 1)?,
                    &arg(a, 2)?,
                    picture()?.as_ref(),
                    size(4)?,
                ))
            };
        }
        match name {
            "readPngDimensions" => {
                let found = read_png_dimensions(&super::diagrams::raw(&a[0])?)?;
                super::read::out(
                    serde_json::json!({ "width": found.width, "height": found.height }),
                )
            }
            "verifyPictureSidecar" => done(verify_picture_sidecar(
                &arg::<String>(a, 0)?,
                &arg(a, 1)?,
                size(2)?,
                arg::<Option<Vec<String>>>(a, 3)?.as_deref(),
            )),
            "verifyLinkChanges" => view!(verify_link_changes),
            "verifyQuietChanges" => view!(verify_quiet_changes),
            "verifyCoverage" => view!(verify_coverage),
            "verifyCoChange" => view!(verify_co_change),
            "verifyRuntimeRoutes" => done(verify_runtime_routes(
                &arg(a, 0)?,
                &arg::<String>(a, 1)?,
                &arg(a, 2)?,
                picture()?.as_ref(),
                routes()?,
                folders()?,
            )),
            "verifyRuntimeDelta" => done(verify_runtime_delta(
                &arg(a, 0)?,
                &arg::<String>(a, 1)?,
                &arg(a, 2)?,
                picture()?.as_ref(),
                routes()?,
                folders()?,
            )),
            _ => Err(Fail::Harness("unknown".into())),
        }
    };
    [
        "readPngDimensions",
        "verifyPictureSidecar",
        "verifyLinkChanges",
        "verifyQuietChanges",
        "verifyCoverage",
        "verifyCoChange",
        "verifyRuntimeRoutes",
        "verifyRuntimeDelta",
    ]
    .contains(&name)
    .then(run)
}
