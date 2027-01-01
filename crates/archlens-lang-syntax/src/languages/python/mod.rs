use super::Table;

pub(super) static TABLE: Table = Table {
    grammar: || tree_sitter_python::LANGUAGE.into(),
    container_separator: ".",
    query: r#"
(decorated_definition
  definition: (class_definition
    name: (identifier) @name)) @definition.class

(class_definition
  name: (identifier) @name) @definition.class

(decorated_definition
  definition: (function_definition
    name: (identifier) @name)) @definition.function

(function_definition
  name: (identifier) @name) @definition.function

; Constant precedes general assignment so top-level module bindings stay constants while collector filters non-container fields.
(module
  (expression_statement
    (assignment
      left: (identifier) @name) @definition.constant))

(assignment
  left: (identifier) @name) @definition.field

(import_statement
  name: [
    (dotted_name) @import.source
    (aliased_import name: (dotted_name) @import.source)
  ]) @import

(import_from_statement
  module_name: (_) @import.source) @import

(call
  function: (attribute
    object: (_) @call.receiver
    attribute: (identifier) @call.name)) @reference.call

(call
  function: (identifier) @call.name) @reference.call

; Named call patterns precede the fallback so indexed/anonymous calls still emit a call site with empty name.
(call) @reference.call

(string) @literal
"#,
};
