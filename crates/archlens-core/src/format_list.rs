//! The registry and the measured fields of a review share one declaration order.
//! Brackets name the review storage and facts type, or stay empty for other inputs.

macro_rules! formats {
    ($($module:ident $variant:ident $field:ident $id:literal $source:ident $slot:ident
        $policy:ident [$($storage:ident $facts:ident $(:: $fact_tail:ident)*)?] $(+ $hook:ident)?,)+) => {
        #[macro_export]
        macro_rules! with_input_formats {
            (registry $emit:ident) => {
                $emit! { $($module $variant $field $id $source $slot $policy $(+ $hook)?,)+ }
            };
            (packing $emit:ident) => {
                $emit! { $($($module $field $storage,)?)+ }
            };
            (measured $emit:ident) => {
                $emit! { $($($field $storage $crate::$facts $(:: $fact_tail)*,)?)+ }
            };
        }

        macro_rules! with_formats {
            (measured $emit:ident) => {
                $emit! { $($($field $storage crate::$facts $(:: $fact_tail)*,)?)+ }
            };
        }
        pub(crate) use with_formats;

        #[deny(unreachable_patterns)]
        pub(crate) fn is_soft(id: &str) -> bool {
            match id {
                $($id => formats!(@soft $policy),)+
                _ => false,
            }
        }
    };
    (@soft Soft) => { true };
    (@soft Hard) => { false };
}

formats! {
    runtime Runtime runtime "runtime" Host Last Hard [],
    istanbul_coverage IstanbulCoverage coverage "istanbul-coverage" Bytes Last Hard [Head review_data::connectors::CoverageInput],
    git_history GitHistory history "git-history" Bytes Last Hard [] + Warnings,
    authored_diagrams AuthoredDiagrams diagrams "authored-diagrams" Bytes All Hard [],
    test_results TestResults test_results "test-results" Bytes All Hard [MeasuredSideResult review_data::connectors::TestResultsFacts] + Mappings,
    trace_spans TraceSpans spans "trace-spans" Bytes Last Soft [ConnectorResult review_data::connectors::TraceSpansFacts],
    gates Gates gates "gates" Bytes All Soft [MeasuredSideResult review_data::connectors::GatesFacts],
    gpu_frame GpuFrame gpu_frame "gpu-frame" Bytes All Soft [MeasuredSideResult review_data::connectors::GpuFrameFacts],
}
