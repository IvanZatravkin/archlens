use super::{ArrowProofLevel, FrameProofLevel, PortModel, PortProofLevel, deserialize_raw};
use crate::doc::Raw;
use archlens_core::diagram::model::Site;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArrowTypeCheck {
    pub proof: PortProofLevel,
    pub detail: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub out_type: Option<Raw>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub in_type: Option<Raw>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub convert: Option<String>,
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArrowFlowCheck {
    pub proof: ArrowProofLevel,
    pub reason: Option<String>,
    pub detail: String,
    #[serde(default, deserialize_with = "deserialize_raw")]
    pub resource: Option<Raw>,
    pub host_site: Option<String>,
    /// TypeScript writes `reason` before `detail`, except where it copies a code checker's verdict.
    #[serde(skip)]
    pub reason_after_detail: bool,
}

impl Serialize for ArrowFlowCheck {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("proof", &self.proof)?;
        let reason = self.reason.as_ref();
        if let Some(reason) = reason.filter(|_| !self.reason_after_detail) {
            map.serialize_entry("reason", reason)?;
        }
        map.serialize_entry("detail", &self.detail)?;
        if let Some(reason) = reason.filter(|_| self.reason_after_detail) {
            map.serialize_entry("reason", reason)?;
        }
        if let Some(resource) = &self.resource {
            map.serialize_entry("resource", resource)?;
        }
        if let Some(host_site) = &self.host_site {
            map.serialize_entry("hostSite", host_site)?;
        }
        map.end()
    }
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArrowEndpointEvidence {
    pub box_id: String,
    pub box_title: String,
    pub port: PortModel,
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ArrowEndpointCheck {
    pub proof: PortProofLevel,
    pub detail: String,
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FileLine {
    pub file: String,
    pub line: u32,
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ChannelCorroboration {
    pub channel: String,
    pub keys: Vec<String>,
    pub send: Vec<FileLine>,
    pub receive: Vec<FileLine>,
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArrowProofModel {
    pub proof: ArrowProofLevel,
    pub proof_detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_sites: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_check: Option<ArrowTypeCheck>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flow_check: Option<ArrowFlowCheck>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub corroboration: Option<ChannelCorroboration>,
    /// Wiring verdict of a half-addressed arrow, kept beside its flow verdict.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint_check: Option<ArrowEndpointCheck>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_endpoint: Option<ArrowEndpointEvidence>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_endpoint: Option<ArrowEndpointEvidence>,
    /// TypeScript writes `reason` after `proofDetail`, except in one of its own literals.
    #[serde(skip)]
    pub reason_before_detail: bool,
}

impl Serialize for ArrowProofModel {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        fn entry<M: SerializeMap, T: Serialize>(
            map: &mut M,
            key: &str,
            value: Option<&T>,
        ) -> Result<(), M::Error> {
            value.map_or(Ok(()), |value| map.serialize_entry(key, value))
        }
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("proof", &self.proof)?;
        let reason = self.reason.as_ref();
        entry(
            &mut map,
            "reason",
            reason.filter(|_| self.reason_before_detail),
        )?;
        map.serialize_entry("proofDetail", &self.proof_detail)?;
        entry(
            &mut map,
            "reason",
            reason.filter(|_| !self.reason_before_detail),
        )?;
        entry(&mut map, "matchedSites", self.matched_sites.as_ref())?;
        entry(&mut map, "typeCheck", self.type_check.as_ref())?;
        entry(&mut map, "flowCheck", self.flow_check.as_ref())?;
        entry(&mut map, "corroboration", self.corroboration.as_ref())?;
        entry(&mut map, "endpointCheck", self.endpoint_check.as_ref())?;
        entry(&mut map, "fromEndpoint", self.from_endpoint.as_ref())?;
        entry(&mut map, "toEndpoint", self.to_endpoint.as_ref())?;
        map.end()
    }
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportOmittedLink {
    pub from: String,
    pub to: String,
    pub sites: usize,
    pub samples: Vec<Site>,
    pub changed_sites: usize,
    pub changed: bool,
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortBundleSummary {
    pub id: String,
    /// Absent when the arrows do not name the box.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    pub arrow_ids: Vec<String>,
    pub port_names: Vec<String>,
    pub label: String,
    pub proof: ArrowProofLevel,
    pub panel_id: String,
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportProofSummary {
    pub arrows: IndexMap<ArrowProofLevel, usize>,
    pub ports: IndexMap<PortProofLevel, usize>,
    pub frame_accesses: IndexMap<FrameProofLevel, usize>,
    pub not_checked_reasons: Vec<String>,
    pub fault_count: usize,
    pub omitted_link_count: usize,
    pub authored_labels_present: bool,
}
