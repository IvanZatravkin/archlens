use std::ffi::CStr;
use std::mem::MaybeUninit;

#[expect(
    clippy::unsafe_removed_from_name,
    reason = "unsafe_libyaml crate alias kept as yaml"
)]
use unsafe_libyaml as yaml;

// @topic yaml-parsing
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScalarStyle {
    Plain,
    SingleQuoted,
    DoubleQuoted,
    Literal,
    Folded,
    Other,
}

// @topic yaml-parsing
pub enum Event {
    DocumentStart,
    DocumentEnd,
    StreamEnd,
    Alias,
    Scalar {
        value: String,
        tag: Option<String>,
        style: ScalarStyle,
        has_content: bool,
    },
    SequenceStart {
        flow: bool,
        anchor: bool,
        tag: Option<String>,
    },
    MappingStart {
        flow: bool,
        anchor: bool,
        tag: Option<String>,
    },
    CollectionEnd,
    Other,
}

// @topic yaml-parsing
#[derive(Clone, Copy, Debug)]
pub struct Position {
    pub line: usize,
    pub column: usize,
}

// @topic yaml-parsing
pub struct EventRead {
    pub event: Event,
    pub start: Position,
    pub end: Position,
}

// @topic yaml-parsing
pub struct ParserProblem {
    pub message: String,
    pub at: Position,
    pub context: Position,
}

// @topic yaml-parsing
pub struct Parser {
    raw: Box<MaybeUninit<yaml::yaml_parser_t>>,
    /// libyaml reads this buffer for the parser's full lifetime.
    _input: String,
}

impl Parser {
    pub fn new(input: String) -> Option<Self> {
        let mut raw = Box::new(MaybeUninit::<yaml::yaml_parser_t>::uninit());
        // SAFETY: the parser is boxed so it never moves, and the owned input buffer remains live
        // and unchanged while the parser uses it.
        unsafe {
            if yaml::yaml_parser_initialize(raw.as_mut_ptr()).fail {
                return None;
            }
            yaml::yaml_parser_set_input_string(
                raw.as_mut_ptr(),
                input.as_ptr(),
                input.len() as u64,
            );
        }
        Some(Self { raw, _input: input })
    }

    /// Returns owned event data and marks; no event-backed reference escapes this call.
    pub fn read_event(&mut self) -> Result<EventRead, ParserProblem> {
        let mut event = MaybeUninit::<yaml::yaml_event_t>::uninit();
        let position = |mark: yaml::yaml_mark_t| Position {
            line: mark.line as usize,
            column: mark.column as usize,
        };
        // SAFETY: the parser was initialized in `new`; the event is read only after a successful
        // parse, and every successfully parsed event is deleted before returning.
        unsafe {
            if yaml::yaml_parser_parse(self.raw.as_mut_ptr(), event.as_mut_ptr()).fail {
                let parser = &*self.raw.as_ptr();
                let message = if parser.problem.is_null() {
                    "YAML syntax error".to_owned()
                } else {
                    CStr::from_ptr(parser.problem.cast())
                        .to_string_lossy()
                        .into_owned()
                };
                return Err(ParserProblem {
                    message,
                    at: position(parser.problem_mark),
                    context: position(parser.context_mark),
                });
            }
            let read = &*event.as_ptr();
            let start = position(read.start_mark);
            let end = position(read.end_mark);
            let decoded = match read.type_ {
                yaml::YAML_DOCUMENT_START_EVENT => Event::DocumentStart,
                yaml::YAML_DOCUMENT_END_EVENT => Event::DocumentEnd,
                yaml::YAML_STREAM_END_EVENT => Event::StreamEnd,
                yaml::YAML_ALIAS_EVENT => Event::Alias,
                yaml::YAML_SCALAR_EVENT => {
                    let scalar = &read.data.scalar;
                    let value = if scalar.length == 0 {
                        &[]
                    } else {
                        // SAFETY: libyaml provides a non-null pointer to `length` readable bytes
                        // for a non-empty scalar, valid until this event is deleted below.
                        std::slice::from_raw_parts(scalar.value, scalar.length as usize)
                    };
                    let tag = (!scalar.tag.is_null()).then(|| {
                        CStr::from_ptr(scalar.tag.cast())
                            .to_string_lossy()
                            .into_owned()
                    });
                    let style = match scalar.style {
                        yaml::YAML_PLAIN_SCALAR_STYLE => ScalarStyle::Plain,
                        yaml::YAML_SINGLE_QUOTED_SCALAR_STYLE => ScalarStyle::SingleQuoted,
                        yaml::YAML_DOUBLE_QUOTED_SCALAR_STYLE => ScalarStyle::DoubleQuoted,
                        yaml::YAML_LITERAL_SCALAR_STYLE => ScalarStyle::Literal,
                        yaml::YAML_FOLDED_SCALAR_STYLE => ScalarStyle::Folded,
                        _ => ScalarStyle::Other,
                    };
                    Event::Scalar {
                        value: String::from_utf8_lossy(value).into_owned(),
                        tag,
                        style,
                        has_content: scalar.length > 0,
                    }
                }
                yaml::YAML_SEQUENCE_START_EVENT => {
                    let sequence = &read.data.sequence_start;
                    let tag = (!sequence.tag.is_null()).then(|| {
                        CStr::from_ptr(sequence.tag.cast())
                            .to_string_lossy()
                            .into_owned()
                    });
                    Event::SequenceStart {
                        flow: sequence.style == yaml::YAML_FLOW_SEQUENCE_STYLE,
                        anchor: !sequence.anchor.is_null(),
                        tag,
                    }
                }
                yaml::YAML_MAPPING_START_EVENT => {
                    let mapping = &read.data.mapping_start;
                    let tag = (!mapping.tag.is_null()).then(|| {
                        CStr::from_ptr(mapping.tag.cast())
                            .to_string_lossy()
                            .into_owned()
                    });
                    Event::MappingStart {
                        flow: mapping.style == yaml::YAML_FLOW_MAPPING_STYLE,
                        anchor: !mapping.anchor.is_null(),
                        tag,
                    }
                }
                yaml::YAML_SEQUENCE_END_EVENT | yaml::YAML_MAPPING_END_EVENT => {
                    Event::CollectionEnd
                }
                _ => Event::Other,
            };
            yaml::yaml_event_delete(event.as_mut_ptr());
            Ok(EventRead {
                event: decoded,
                start,
                end,
            })
        }
    }
}

impl Drop for Parser {
    fn drop(&mut self) {
        // SAFETY: initialized in `new` and deleted only here.
        unsafe { yaml::yaml_parser_delete(self.raw.as_mut_ptr()) }
    }
}
