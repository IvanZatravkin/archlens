use archlens_types::is_js_space;
use tree_sitter::Node;

use super::use_tree::{expand_use_tree, format_use_path, is_pub_vis};
use super::{
    ModDeclSummary, ModuleBlockSummary, UseSummary, attr_path, cfg_value, combine_cfg,
    has_macro_item_like, is_file_macro, is_skippable_for_uses, macro_mod_names, macro_of,
    node_text, path_attribute, pos_of,
};

pub(super) fn extract_block_summary(
    block: Node<'_>,
    source: &str,
    out: &mut ModuleBlockSummary,
    in_module_scope: bool,
    scope_suffix: &str,
    rel_cfg: Option<&str>,
) {
    let mut cursor = block.walk();
    let mut attributes: Vec<&str> = Vec::new();
    for child in block.named_children(&mut cursor) {
        let kind = child.kind();
        match kind {
            "inner_attribute_item" | "line_comment" | "block_comment" => continue,
            "attribute_item" => {
                attributes.push(node_text(child, source));
                continue;
            }
            _ => {}
        }
        let own_cfg = if attributes.is_empty() {
            None
        } else {
            cfg_value(&attributes)
        };
        let eff_cfg = if own_cfg.is_some() {
            combine_cfg(rel_cfg, own_cfg.as_deref())
        } else {
            None
        };
        let eff_cfg_ref = eff_cfg.as_deref().or(rel_cfg);

        if kind == "mod_item" {
            if in_module_scope {
                collect_mod_declaration(child, source, out, &attributes, own_cfg);
            }
            attributes.clear();
            continue;
        }

        collect_exported_macro(child, source, &attributes, out);
        attributes.clear();

        if in_module_scope && let Some(macro_node) = macro_of(child) {
            collect_macro_invocation(macro_node, source, out);
            continue;
        }

        if in_module_scope {
            collect_item_declaration(child, source, out);
        }

        if kind == "use_declaration" {
            collect_use_declaration(child, source, out, scope_suffix, eff_cfg_ref);
            continue;
        }

        if is_skippable_for_uses(kind) || child.named_child_count() == 0 {
            continue;
        }
        if kind == "block" {
            let p = child.start_position();
            let next_suffix = format!("{scope_suffix}:{}:{}", p.row, p.column);
            extract_block_summary(child, source, out, false, &next_suffix, eff_cfg_ref);
        } else {
            extract_block_summary(child, source, out, false, scope_suffix, eff_cfg_ref);
        }
    }
}

fn collect_mod_declaration(
    child: Node<'_>,
    source: &str,
    out: &mut ModuleBlockSummary,
    attributes: &[&str],
    own_cfg: Option<String>,
) {
    if let Some(name_node) = child.child_by_field_name("name") {
        let name = node_text(name_node, source);
        if !name.is_empty() {
            let (line, column) = pos_of(child);
            let path_attr = path_attribute(attributes).map(|s| s.to_string());
            let inline_body = child.child_by_field_name("body").map(|mod_body| {
                let mut sub = ModuleBlockSummary::default();
                extract_block_summary(mod_body, source, &mut sub, true, "", None);
                Box::new(sub)
            });
            out.mod_decls.push(ModDeclSummary {
                name: name.to_string(),
                line,
                column,
                own_cfg,
                path_attr,
                inline_body,
            });
        }
    }
}

fn collect_exported_macro(
    child: Node<'_>,
    source: &str,
    attributes: &[&str],
    out: &mut ModuleBlockSummary,
) {
    if child.kind() == "macro_definition"
        && attributes
            .iter()
            .any(|a| a.contains("macro_export") && attr_path(a) == "macro_export")
        && let Some(n) = child.child_by_field_name("name")
    {
        let mn = node_text(n, source);
        if !mn.is_empty() {
            out.exported_macros.push(mn.to_string());
        }
    }
}

fn collect_macro_invocation(macro_node: Node<'_>, source: &str, out: &mut ModuleBlockSummary) {
    let macro_text = macro_node
        .child_by_field_name("macro")
        .map(|n| node_text(n, source))
        .unwrap_or("");
    let name = macro_text.rsplit("::").next().unwrap_or("");
    let mut mcursor = macro_node.walk();
    let tokens = macro_node
        .named_children(&mut mcursor)
        .find(|c| c.kind() == "token_tree")
        .map(|n| node_text(n, source))
        .unwrap_or("");
    let (line, _) = pos_of(macro_node);
    if is_file_macro(name) {
        let words = tokens.split(is_js_space).filter(|word| !word.is_empty());
        let compact = words.collect::<Vec<&str>>().join(" ");
        let units: Vec<u16> = compact.encode_utf16().collect();
        let shown = if units.len() > 80 {
            format!("{}...", String::from_utf16_lossy(&units[..77]))
        } else {
            compact
        };
        out.macro_limits.push((
            line,
            format!(
                "{name}!{shown} may include mod or use items; file-including macros are not expanded"
            ),
        ));
    } else if name != "compile_error" {
        if has_macro_item_like(tokens) {
            out.macro_limits.push((
                line,
                "macro invocation may generate mod or use items; macros are not expanded"
                    .to_string(),
            ));
        }
        out.has_item_macro = true;
        for mod_name in macro_mod_names(tokens) {
            out.macro_mod_decls.push((line, mod_name.to_string()));
        }
    }
}

fn collect_item_declaration(child: Node<'_>, source: &str, out: &mut ModuleBlockSummary) {
    if matches!(
        child.kind(),
        "struct_item"
            | "enum_item"
            | "union_item"
            | "type_item"
            | "trait_item"
            | "function_item"
            | "const_item"
            | "static_item"
            | "macro_definition"
    ) && let Some(n) = child.child_by_field_name("name")
    {
        let name = node_text(n, source);
        if !name.is_empty() {
            out.decls.push(name.to_string());
            if child.kind() == "enum_item" {
                let mut variants = Vec::new();
                if let Some(body) = child.child_by_field_name("body") {
                    let mut vc = body.walk();
                    for v in body.named_children(&mut vc) {
                        if v.kind() == "enum_variant"
                            && let Some(vn) = v.child_by_field_name("name")
                        {
                            let vs = node_text(vn, source);
                            if !vs.is_empty() {
                                variants.push(vs.to_string());
                            }
                        }
                    }
                }
                out.enum_variants.push((name.to_string(), variants));
            }
        }
    }
}

fn collect_use_declaration(
    child: Node<'_>,
    source: &str,
    out: &mut ModuleBlockSummary,
    scope_suffix: &str,
    eff_cfg_ref: Option<&str>,
) {
    let argument = child.child_by_field_name("argument");
    let is_pub = is_pub_vis(child);
    let (decl_line, decl_col) = pos_of(child);
    let leaves = match argument {
        Some(arg) if !child.has_error() => expand_use_tree(arg, source, &[])
            .into_iter()
            .filter(|l| !l.segments.is_empty())
            .collect::<Vec<_>>(),
        _ => Vec::new(),
    };
    if child.has_error() || argument.is_none() || leaves.is_empty() {
        out.uses.push(UseSummary {
            segments: Vec::new(),
            alias: None,
            is_pub,
            line: decl_line,
            declaration_line: decl_line,
            declaration_column: decl_col,
            unparsed: true,
            raw_path: node_text(child, source).to_string(),
            scope_suffix: scope_suffix.to_string(),
            rel_cfg: eff_cfg_ref.map(|s| s.to_string()),
        });
        return;
    }
    for leaf in leaves {
        if is_pub && leaf.is_wildcard {
            out.has_glob_reexport = true;
        }
        let raw_path = format_use_path(&leaf.segments);
        out.uses.push(UseSummary {
            segments: leaf.segments,
            alias: leaf.alias,
            is_pub,
            line: leaf.line,
            declaration_line: decl_line,
            declaration_column: decl_col,
            unparsed: false,
            raw_path,
            scope_suffix: scope_suffix.to_string(),
            rel_cfg: eff_cfg_ref.map(|s| s.to_string()),
        });
    }
}
