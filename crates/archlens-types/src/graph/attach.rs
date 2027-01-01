//! Evidence families a query can select or attach, and the join key an extension uses.

// @topic query-engine-evaluation
/// What a row's `joinKey` names.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum JoinKey {
    /// The id of any entity: a declaration, or a member such as a method or constructor.
    EntityId,
    /// A capture-relative file path.
    File,
}

// @topic query-engine-evaluation
/// One kind of `extension` row a source provides. A source that is absent is reported by name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Family {
    pub kind: &'static str,
    pub provider: &'static str,
    pub key: JoinKey,
    pub link_roles: &'static [&'static str],
}
