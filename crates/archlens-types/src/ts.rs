use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Virtual capture root inside the in-memory VFS.
pub const VIRTUAL_ROOT: &str = "/capture";

// @topic ts-compiler-adapter
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct FileId(pub u32);

// @topic ts-compiler-adapter
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct NodeId(pub u32);

// @topic ts-compiler-adapter
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct SymbolId(pub u32);

// @topic ts-compiler-adapter
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct TypeId(pub u32);

// @topic ts-compiler-adapter
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct SignatureId(pub u32);

// @topic ts-compiler-adapter
/// UTF-16 code-unit offsets and 1-based line/column positions matching TypeScript / ArchLens.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Span {
    pub file: String,
    pub line: u32,
    pub column: u32,
    pub end_line: u32,
    pub end_column: u32,
    pub start: u32,
    pub end: u32,
}

// @topic ts-compiler-adapter
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ModuleTargetState {
    Internal,
    External,
    LocalMissing,
    Uncaptured,
    Unclassified,
    Dynamic,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleTarget {
    pub state: ModuleTargetState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidates: Option<Vec<String>>,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolutionLimit {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    pub detail: String,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UncapturedEntry {
    pub path: String,
    pub kind: String,
    pub reason: String,
}

// @topic ts-compiler-adapter
/// Owned input for constructing an isolated, unshared `TsProgram` from captured bytes only.
#[derive(Clone, Debug, Default)]
pub struct TsProgramInput {
    pub files: BTreeMap<String, String>,
    pub links: BTreeMap<String, String>,
    pub uncaptured: Vec<UncapturedEntry>,
    /// The uncaptured files that the capture reports as missing: an import of one is `Uncaptured`.
    pub omitted: Vec<String>,
    pub inventory: Vec<String>,
    /// Explicit tsconfig/jsconfig path relative to snapshot root, or `None` for options-only mode.
    pub tsconfig: Option<String>,
    /// Review mode mirrors `arch-engine` ts7-config `review: true` (allowJs, skipLibCheck, strict, ESNext, Preserve).
    pub review: bool,
    pub require_valid_config: bool,
    /// Optional explicit code root paths (relative to snapshot root). When `None`, all captured TS/JS files are roots.
    pub source_roots: Option<Vec<String>>,
    /// Optional compiler option overrides (e.g. `baseUrl`, `paths`).
    pub base_url_override: Option<String>,
}

// @topic ts-compiler-adapter
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SyntaxKind {
    SourceFile,
    Identifier,
    PrivateIdentifier,
    StringLiteral,
    NoSubstitutionTemplateLiteral,
    NumericLiteral,
    BigIntLiteral,
    TrueKeyword,
    FalseKeyword,
    NullKeyword,
    ThisKeyword,
    SuperKeyword,
    ImportKeyword,
    DeclareKeyword,
    ExportKeyword,
    DefaultKeyword,
    AsyncKeyword,
    AbstractKeyword,
    StaticKeyword,
    PrivateKeyword,
    ProtectedKeyword,
    PublicKeyword,
    ReadonlyKeyword,
    ConstKeyword,
    Block,
    VariableStatement,
    VariableDeclarationList,
    VariableDeclaration,
    ExpressionStatement,
    IfStatement,
    DoStatement,
    WithStatement,
    DebuggerStatement,
    WhileStatement,
    ForStatement,
    ForInStatement,
    ForOfStatement,
    ContinueStatement,
    BreakStatement,
    ReturnStatement,
    SwitchStatement,
    CaseClause,
    DefaultClause,
    LabeledStatement,
    ThrowStatement,
    TryStatement,
    CatchClause,
    FunctionDeclaration,
    ClassDeclaration,
    InterfaceDeclaration,
    TypeAliasDeclaration,
    JSTypeAliasDeclaration,
    TypeParameter,
    EnumDeclaration,
    EnumMember,
    ClassStaticBlockDeclaration,
    SemicolonClassElement,
    RegularExpressionLiteral,
    JsxText,
    ModuleDeclaration,
    ModuleBlock,
    ImportEqualsDeclaration,
    ExternalModuleReference,
    ImportDeclaration,
    ImportClause,
    NamespaceImport,
    NamedImports,
    ImportSpecifier,
    ExportAssignment,
    ExportDeclaration,
    NamedExports,
    NamespaceExport,
    ExportSpecifier,
    PropertySignature,
    PropertyDeclaration,
    MethodSignature,
    MethodDeclaration,
    Constructor,
    GetAccessor,
    SetAccessor,
    CallSignature,
    ConstructSignature,
    IndexSignature,
    Parameter,
    Decorator,
    PropertyAccessExpression,
    ElementAccessExpression,
    CallExpression,
    NewExpression,
    TaggedTemplateExpression,
    TypeAssertionExpression,
    ParenthesizedExpression,
    FunctionExpression,
    ArrowFunction,
    DeleteExpression,
    TypeOfExpression,
    VoidExpression,
    AwaitExpression,
    PrefixUnaryExpression,
    PostfixUnaryExpression,
    BinaryExpression,
    ConditionalExpression,
    TemplateExpression,
    TemplateSpan,
    YieldExpression,
    SpreadElement,
    ClassExpression,
    AsExpression,
    NonNullExpression,
    SatisfiesExpression,
    MetaProperty,
    ArrayLiteralExpression,
    ObjectLiteralExpression,
    PropertyAssignment,
    ShorthandPropertyAssignment,
    SpreadAssignment,
    ComputedPropertyName,
    ObjectBindingPattern,
    ArrayBindingPattern,
    BindingElement,
    TypeReference,
    FunctionType,
    ConstructorType,
    TypeQuery,
    TypeLiteral,
    ArrayType,
    TupleType,
    UnionType,
    IntersectionType,
    ParenthesizedType,
    IndexedAccessType,
    MappedType,
    LiteralType,
    ImportType,
    ExpressionWithTypeArguments,
    HeritageClause,
    QualifiedName,
    JsxElement,
    JsxSelfClosingElement,
    JsxOpeningElement,
    JsxClosingElement,
    JsxFragment,
    JsxOpeningFragment,
    JsxClosingFragment,
    JsxAttribute,
    JsxAttributes,
    JsxSpreadAttribute,
    JsxExpression,
    JsxNamespacedName,
    EqualsToken,
    CommaToken,
    AmpersandAmpersandToken,
    BarBarToken,
    QuestionQuestionToken,
    ExtendsKeyword,
    ImplementsKeyword,
    OmittedExpression,
    Other(u16),
}

impl SyntaxKind {
    pub const fn is_class_like(self) -> bool {
        matches!(self, Self::ClassDeclaration | Self::ClassExpression)
    }

    pub const fn is_function_like(self) -> bool {
        matches!(
            self,
            Self::FunctionDeclaration
                | Self::FunctionExpression
                | Self::ArrowFunction
                | Self::MethodDeclaration
                | Self::Constructor
                | Self::GetAccessor
                | Self::SetAccessor
        )
    }

    pub const fn is_string_literal_like(self) -> bool {
        matches!(
            self,
            Self::StringLiteral | Self::NoSubstitutionTemplateLiteral
        )
    }
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SymbolInfo {
    pub id: SymbolId,
    pub name: String,
    pub is_alias: bool,
    pub flags_bits: u32,
    pub declaration_count: usize,
    pub has_value_declaration: bool,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TypeGroup {
    pub is_any: bool,
    pub is_void: bool,
    pub is_never: bool,
    pub is_object: bool,
    pub is_error: bool,
    pub is_union: bool,
    pub is_intersection: bool,
    pub symbol: Option<SymbolId>,
    pub alias_symbol: Option<SymbolId>,
    pub constituents: Vec<TypeId>,
    pub type_arguments: Vec<TypeId>,
    pub alias_type_arguments: Vec<TypeId>,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TypeMembers {
    pub bases: Vec<TypeId>,
    pub properties: Vec<SymbolId>,
    pub call_signatures: Vec<SignatureId>,
    pub construct_signatures: Vec<SignatureId>,
    pub string_index: Option<TypeId>,
    pub number_index: Option<TypeId>,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignatureParts {
    pub parameters: Vec<SymbolId>,
    pub return_type: TypeId,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticInfo {
    pub code: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    pub pos: u32,
    pub end: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    pub text: String,
    pub message_chain: Vec<String>,
}

// @topic ts-compiler-adapter
/// What decides whether a file's code runs as strict mode and inside the CommonJS wrapper.
#[derive(Clone, Copy, Debug)]
pub struct ScriptContext {
    pub javascript: bool,
    pub typescript: bool,
    pub external_module: bool,
    /// An external module by its own `import` or `export`, not by forced or CommonJS detection.
    pub own_module_syntax: bool,
    pub es_format: bool,
    pub common_js_format: bool,
    pub common_js_module_option: bool,
    pub strict_option: bool,
}

// @topic ts-compiler-adapter
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SignatureKind {
    Call,
    Construct,
}

// @topic ts-compiler-adapter
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BinaryOpKind {
    Equals,
    Comma,
    AmpersandAmpersand,
    BarBar,
    QuestionQuestion,
    Assignment,
    Other,
}

// @topic ts-compiler-adapter
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeclListKind {
    Var,
    Let,
    Const,
    Using,
    AwaitUsing,
}

// @topic ts-compiler-adapter
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImportAttribute {
    pub name: String,
    pub value: Option<String>,
}

// @topic utf16-text-slicing
pub fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t'..='\r'
            | ' '
            | '\u{a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

// @topic utf16-text-slicing
pub fn collapse_space(value: &str) -> String {
    value
        .split(is_js_space)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}
