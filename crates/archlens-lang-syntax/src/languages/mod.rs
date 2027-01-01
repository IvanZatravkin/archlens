use archlens_types::languages::TreeSitterLanguage;

/// The lowest query pattern index wins when two patterns capture the same name or span.
pub(crate) struct Table {
    pub(crate) grammar: fn() -> tree_sitter::Language,
    pub(crate) container_separator: &'static str,
    pub(crate) query: &'static str,
}

mod go;
mod python;
mod ruby;

macro_rules! grammar_tables {
    ($($module:ident $variant:ident $(($table:ident))? $(=> $dispatch:ident)?,)+) => {
        grammar_tables!(@tables $($($module $variant $table,)?)+);
    };
    (@tables $($module:ident $variant:ident $table:ident,)+) => {
        pub(crate) fn grammar_table(language: TreeSitterLanguage) -> &'static Table {
            match language {
                $(TreeSitterLanguage::$variant => &$module::$table,)+
            }
        }
    };
}

archlens_types::with_languages!(grammar_tables);
