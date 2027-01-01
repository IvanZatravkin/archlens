use super::Table;

pub(super) static TABLE: Table = Table {
    grammar: || tree_sitter_ruby::LANGUAGE.into(),
    container_separator: "::",
    query: r#"
(module
  name: [(constant) (scope_resolution)] @name) @definition.module

(class
  name: [(constant) (scope_resolution)] @name) @definition.class

; Precedes plain (method) so lowest patternIndex promotes eigenclass methods to singleton-method.
(singleton_class
  body: (body_statement
    (method
      name: (_) @name) @definition.singleton-method))

(singleton_method
  name: (_) @name) @definition.singleton-method

; Uses @definition.function so top-level def stays a declaration while class/module methods become members.
(method
  name: (_) @name) @definition.function

(assignment
  left: (constant) @name) @definition.constant

(call
  method: (identifier) @_import_fn
  arguments: (argument_list
    (string
      (string_content) @import.source))
  (#match? @_import_fn "^(require|require_relative)$")) @import

; Receiver pattern precedes bare-call pattern so receiver calls deduplicate cleanly on the call span.
(call
  receiver: (_) @call.receiver
  method: (identifier) @call.name
  (#not-match? @call.name "^(require|require_relative)$")) @reference.call

(call
  method: (identifier) @call.name
  (#not-match? @call.name "^(require|require_relative)$")) @reference.call

(string) @literal
"#,
};
