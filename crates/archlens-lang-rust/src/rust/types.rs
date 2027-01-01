use std::borrow::Borrow;
use std::hash::Hash;

use rustc_hash::FxHashMap;

#[derive(Clone, Debug)]
pub(crate) struct RustTreeRoot {
    pub(crate) crate_id: String,
    pub(crate) manifest: String,
    pub(crate) target: String,
    pub(crate) file: String,
    pub(crate) id: String,
}

#[derive(Clone, Debug)]
pub(crate) struct RustCrateTarget {
    pub(crate) path: String,
}

#[derive(Clone, Debug)]
pub(crate) struct RustCrateInput {
    pub(crate) manifest: String,
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) directory: String,
    pub(crate) lib_root: Option<String>,
    pub(crate) target_roots: Vec<String>,
    pub(crate) targets: Vec<RustCrateTarget>,
    pub(crate) dep_idents: FxHashMap<String, Option<String>>,
}

#[derive(Clone, Debug)]
pub(crate) struct RustCrateUseDependency {
    pub(crate) from_manifest: String,
    pub(crate) to_manifest: String,
    pub(crate) alias: String,
}

/// Insertion-ordered map backed by `Vec` + `FxHashMap` (avoids an `indexmap` dependency).
#[derive(Clone, Debug)]
pub(crate) struct OrderedMap<K, V> {
    entries: Vec<(K, V)>,
    index: FxHashMap<K, usize>,
}

impl<K, V> Default for OrderedMap<K, V> {
    fn default() -> Self {
        Self {
            entries: Vec::new(),
            index: FxHashMap::default(),
        }
    }
}

impl<K: Clone + Eq + Hash, V> OrderedMap<K, V> {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn insert(&mut self, key: K, value: V) -> Option<V> {
        if let Some(&idx) = self.index.get(&key) {
            Some(std::mem::replace(&mut self.entries[idx].1, value))
        } else {
            let idx = self.entries.len();
            self.index.insert(key.clone(), idx);
            self.entries.push((key, value));
            None
        }
    }

    pub(crate) fn get<Q>(&self, key: &Q) -> Option<&V>
    where
        K: Borrow<Q>,
        Q: Eq + Hash + ?Sized,
    {
        self.index.get(key).map(|&idx| &self.entries[idx].1)
    }

    pub(crate) fn contains_key<Q>(&self, key: &Q) -> bool
    where
        K: Borrow<Q>,
        Q: Eq + Hash + ?Sized,
    {
        self.index.contains_key(key)
    }

    pub(crate) fn or_default_mut(&mut self, key: K) -> &mut V
    where
        V: Default,
    {
        if let Some(&idx) = self.index.get(&key) {
            &mut self.entries[idx].1
        } else {
            let idx = self.entries.len();
            self.index.insert(key.clone(), idx);
            self.entries.push((key, V::default()));
            &mut self.entries[idx].1
        }
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = (&K, &V)> {
        self.entries.iter().map(|(k, v)| (k, v))
    }

    pub(crate) fn values(&self) -> impl Iterator<Item = &V> {
        self.entries.iter().map(|(_, v)| v)
    }

    pub(crate) fn into_values(self) -> impl Iterator<Item = V> {
        self.entries.into_iter().map(|(_, v)| v)
    }
}
