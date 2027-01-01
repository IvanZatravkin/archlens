use super::shader::is_identifier;
use archlens_types::{ChannelConfig, ChannelEndpointConfig};
use serde_json::Value;

use crate::js::utf16_len;
use crate::validate::{
    as_object, assert_allowed_keys, assert_non_empty_string, assert_optional_string,
    assert_string_array, safe_integer,
};

fn validate_channel_endpoint_config(
    value: Option<&Value>,
    where_: &str,
) -> Result<ChannelEndpointConfig, String> {
    let obj = as_object(value, where_)?;
    assert_allowed_keys(obj, &["scope", "call", "keyArg", "keyProp"], where_)?;
    let scope_where = format!("{where_}.scope");
    let scope = match obj.get("scope") {
        Some(one @ Value::String(_)) => {
            vec![assert_non_empty_string(Some(one), &scope_where)?.to_string()]
        }
        many => assert_string_array(many, &scope_where)?,
    };
    if scope.is_empty() {
        return Err(format!(
            "{scope_where} must contain at least one nonempty string"
        ));
    }
    let call = assert_non_empty_string(obj.get("call"), &format!("{where_}.call"))?;
    if !is_identifier(call, true) {
        return Err(format!("{where_}.call must be a valid identifier"));
    }
    let key_arg = safe_integer(obj.get("keyArg"))
        .filter(|n| (0.0..=32.0).contains(n))
        .ok_or_else(|| format!("{where_}.keyArg must be a safe integer from 0 to 32"))?;
    let key_prop = match obj.get("keyProp") {
        Some(prop) => {
            let prop = assert_non_empty_string(Some(prop), &format!("{where_}.keyProp"))?;
            if !is_identifier(prop, true) {
                return Err(format!("{where_}.keyProp must be a valid identifier"));
            }
            Some(prop.to_string())
        }
        None => None,
    };
    Ok(ChannelEndpointConfig {
        scope,
        call: call.to_string(),
        key_arg: key_arg as usize,
        key_prop,
    })
}

pub(super) fn validate_channels_config(value: &Value) -> Result<Vec<ChannelConfig>, String> {
    let entries = value
        .as_array()
        .filter(|a| a.len() <= 64)
        .ok_or("channels must be an array of at most 64 entries")?;
    let mut ids = std::collections::HashSet::new();
    let mut channels = Vec::with_capacity(entries.len());
    for (index, raw) in entries.iter().enumerate() {
        let where_ = format!("channels[{index}]");
        let entry = as_object(Some(raw), &where_)?;
        assert_allowed_keys(entry, &["id", "label", "send", "receive"], &where_)?;
        let id = assert_non_empty_string(entry.get("id"), &format!("{where_}.id"))?;
        let well_formed = id.len() <= 64
            && id.starts_with(|c: char| c.is_ascii_lowercase())
            && id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !well_formed || id == "message" || id == "transfer" {
            return Err(format!(
                "{where_}.id must be a channel id other than message or transfer"
            ));
        }
        if !ids.insert(id) {
            return Err(format!("Duplicate channel id: {id}"));
        }
        let label = assert_optional_string(entry.get("label"), &format!("{where_}.label"))?;
        if label.is_some_and(|l| utf16_len(l) > 80) {
            return Err(format!("{where_}.label exceeds 80 characters"));
        }
        channels.push(ChannelConfig {
            id: id.to_string(),
            label: label.map(str::to_string),
            send: validate_channel_endpoint_config(entry.get("send"), &format!("{where_}.send"))?,
            receive: validate_channel_endpoint_config(
                entry.get("receive"),
                &format!("{where_}.receive"),
            )?,
        });
    }
    Ok(channels)
}
