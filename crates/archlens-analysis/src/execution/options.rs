use serde::Deserialize;
use serde_json::Value as JsonValue;

use archlens_core::execution_config::validate_execution_config;

// ---- Trusted configuration (mirrors `ExecutionConfig` in model.ts, and presets.ts) ----

pub(super) const DEFAULT_MAX_CONTEXTS: usize = 96;
pub(super) const DEFAULT_MAX_PASSES: u32 = 48;
const REACT_PRESET_HOOKS: [&str; 4] = ["useEffect", "useLayoutEffect", "useCallback", "useMemo"];

#[derive(Clone, Debug, Deserialize)]
pub(super) struct ExecutionEntry {
    pub(super) file: String,
    pub(super) symbol: Option<String>,
    pub(super) kind: String,
    pub(super) label: Option<String>,
    pub(super) mode: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub(super) struct CallbackRule {
    pub(super) module: String,
    pub(super) export: String,
    // Numbers arrive as written, so `48.0` is as good as `48`.
    pub(super) argument: f64,
    pub(super) trigger: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum CallbackPreset {
    React,
}

// @topic points-to-execution
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionOptions {
    #[serde(default)]
    entries: Vec<ExecutionEntry>,
    discover_html: Option<bool>,
    #[serde(default)]
    callbacks: Vec<CallbackRule>,
    #[serde(default)]
    callback_presets: Vec<CallbackPreset>,
    max_contexts: Option<f64>,
    max_passes: Option<f64>,
}

impl ExecutionOptions {
    pub(super) fn entries(&self) -> &[ExecutionEntry] {
        &self.entries
    }

    pub(super) fn discover_html(&self) -> bool {
        self.discover_html != Some(false)
    }

    pub(super) fn max_contexts(&self) -> Option<f64> {
        self.max_contexts
    }

    pub(super) fn max_passes(&self) -> Option<f64> {
        self.max_passes
    }
    /// `config.execution`, refused as `validateExecutionConfig` refuses it.
    pub fn from_config(value: Option<&JsonValue>) -> Result<Self, String> {
        let Some(value) = value else {
            return Ok(Self::default());
        };
        validate_execution_config(Some(value))?;
        Self::deserialize(value).map_err(|error| format!("execution: {error}"))
    }

    pub(super) fn react(&self) -> bool {
        self.callback_presets.contains(&CallbackPreset::React)
    }

    /// Configured callback contracts first, then those of the presets.
    pub(super) fn callback_rules(&self) -> Vec<CallbackRule> {
        let presets = self
            .callback_presets
            .iter()
            .flat_map(|preset| match preset {
                CallbackPreset::React => REACT_PRESET_HOOKS.map(|hook| CallbackRule {
                    module: "react".into(),
                    export: hook.into(),
                    argument: 0.0,
                    trigger: format!("preset react: React {hook}"),
                }),
            });
        self.callbacks.iter().cloned().chain(presets).collect()
    }
}
