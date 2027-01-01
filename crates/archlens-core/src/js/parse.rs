use super::objects::js_key_order;
use super::serde_numbers::json_number;
use serde_json::{Map, Value};

enum JsonFault {
    /// An unexpected code unit at a position, or the end of input.
    Token(usize),
    /// A complaint V8 words with a position.
    At(&'static str, usize),
}

struct JsonParser {
    units: Vec<u16>,
    pos: usize,
}

impl JsonParser {
    fn peek(&self) -> Option<u8> {
        self.units
            .get(self.pos)
            .map(|&u| u8::try_from(u).unwrap_or(0xff))
    }

    fn skip_space(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.pos += 1;
        }
    }

    fn eat(&mut self, c: u8) -> bool {
        let found = self.peek() == Some(c);
        self.pos += usize::from(found);
        found
    }

    fn digits(&mut self) -> usize {
        let start = self.pos;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.pos += 1;
        }
        self.pos - start
    }

    fn value(&mut self, depth: usize) -> Result<Value, JsonFault> {
        self.skip_space();
        // Bounds the recursion; V8 has no limit short of its stack.
        if depth > 1000 {
            return Err(JsonFault::At("JSON nested too deeply", self.pos));
        }
        match self.peek() {
            Some(b'{') => self.object(depth),
            Some(b'[') => self.array(depth),
            Some(b'"') => self.string().map(Value::String),
            Some(b'-' | b'0'..=b'9') => self.number(),
            Some(b't') => self.literal("true", Value::Bool(true)),
            Some(b'f') => self.literal("false", Value::Bool(false)),
            Some(b'n') => self.literal("null", Value::Null),
            _ => Err(JsonFault::Token(self.pos)),
        }
    }

    fn literal(&mut self, word: &str, value: Value) -> Result<Value, JsonFault> {
        for c in word.bytes() {
            if !self.eat(c) {
                return Err(JsonFault::Token(self.pos));
            }
        }
        Ok(value)
    }

    fn object(&mut self, depth: usize) -> Result<Value, JsonFault> {
        self.pos += 1;
        let mut map = Map::new();
        self.skip_space();
        if !self.eat(b'}') {
            let mut expected = "Expected property name or '}'";
            loop {
                self.skip_space();
                if self.peek() != Some(b'"') {
                    return Err(JsonFault::At(expected, self.pos));
                }
                let key = self.string()?;
                self.skip_space();
                if !self.eat(b':') {
                    return Err(JsonFault::At("Expected ':' after property name", self.pos));
                }
                let value = self.value(depth + 1)?;
                map.insert(key, value);
                self.skip_space();
                if self.eat(b'}') {
                    break;
                }
                if !self.eat(b',') {
                    return Err(JsonFault::At(
                        "Expected ',' or '}' after property value",
                        self.pos,
                    ));
                }
                expected = "Expected double-quoted property name";
            }
        }
        js_key_order(&mut map);
        Ok(Value::Object(map))
    }

    fn array(&mut self, depth: usize) -> Result<Value, JsonFault> {
        self.pos += 1;
        let mut items = Vec::new();
        self.skip_space();
        if !self.eat(b']') {
            loop {
                items.push(self.value(depth + 1)?);
                self.skip_space();
                if self.eat(b']') {
                    break;
                }
                if !self.eat(b',') {
                    return Err(JsonFault::At(
                        "Expected ',' or ']' after array element",
                        self.pos,
                    ));
                }
            }
        }
        Ok(Value::Array(items))
    }

    /// A lone surrogate escape becomes U+FFFD, which a Rust string cannot avoid.
    fn string(&mut self) -> Result<String, JsonFault> {
        self.pos += 1;
        let mut out = Vec::new();
        loop {
            let Some(&unit) = self.units.get(self.pos) else {
                return Err(JsonFault::At("Unterminated string", self.pos));
            };
            if unit < 0x20 {
                return Err(JsonFault::At(
                    "Bad control character in string literal",
                    self.pos,
                ));
            }
            self.pos += 1;
            match u8::try_from(unit) {
                Ok(b'"') => return Ok(String::from_utf16_lossy(&out)),
                Ok(b'\\') => out.push(self.escape()?),
                _ => out.push(unit),
            }
        }
    }

    fn escape(&mut self) -> Result<u16, JsonFault> {
        let c = self.peek().ok_or(JsonFault::Token(self.units.len()))?;
        let unit = match c {
            b'"' | b'\\' | b'/' => u16::from(c),
            b'b' => 8,
            b'f' => 12,
            b'n' => 10,
            b'r' => 13,
            b't' => 9,
            b'u' => {
                let mut code = 0u16;
                for _ in 0..4 {
                    self.pos += 1;
                    let digit = self.peek().and_then(|d| (d as char).to_digit(16));
                    let digit = digit.ok_or(JsonFault::At("Bad Unicode escape", self.pos))?;
                    code = code * 16 + digit as u16;
                }
                code
            }
            _ => return Err(JsonFault::At("Bad escaped character", self.pos)),
        };
        self.pos += 1;
        Ok(unit)
    }

    fn number(&mut self) -> Result<Value, JsonFault> {
        let start = self.pos;
        self.eat(b'-');
        if self.eat(b'0') {
            if matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(JsonFault::At("Unexpected number", self.pos));
            }
        } else if self.digits() == 0 {
            return Err(JsonFault::At("No number after minus sign", self.pos));
        }
        if self.eat(b'.') && self.digits() == 0 {
            return Err(JsonFault::At("Unterminated fractional number", self.pos));
        }
        if self.eat(b'e') || self.eat(b'E') {
            let _ = self.eat(b'+') || self.eat(b'-');
            if self.digits() == 0 {
                return Err(JsonFault::At("Exponent part is missing a number", self.pos));
            }
        }
        let text = String::from_utf16_lossy(&self.units[start..self.pos]);
        let x: f64 = text.parse().expect("a JSON number is a float");
        // Infinity has no JSON value; it becomes null, as `JSON.stringify` would print it.
        Ok(json_number(x))
    }

    fn message(&self, fault: JsonFault) -> String {
        let (what, pos) = match fault {
            JsonFault::Token(pos) => return self.token_message(pos),
            JsonFault::At(what, pos) => (what, pos),
        };
        let before = &self.units[..pos];
        let mut line = 1;
        let mut line_start = 0;
        for (i, &u) in before.iter().enumerate() {
            if u == 10 || (u == 13 && before.get(i + 1) != Some(&10)) {
                line += 1;
                line_start = i + 1;
            }
        }
        let column = pos - line_start + 1;
        format!("{what} in JSON at position {pos} (line {line} column {column})")
    }

    fn token_message(&self, pos: usize) -> String {
        let Some(&token) = self.units.get(pos) else {
            return "Unexpected end of JSON input".to_string();
        };
        let len = self.units.len();
        let source = String::from_utf16_lossy(&self.units);
        if matches!(
            source.as_str(),
            "NaN" | "Infinity" | "undefined" | "[object Object]"
        ) {
            return format!("\"{source}\" is not valid JSON");
        }
        let part = |from: usize, to: usize| String::from_utf16_lossy(&self.units[from..to]);
        let context = if len <= 20 {
            format!("\"{source}\"")
        } else if pos < 10 {
            format!("\"{}\"...", part(0, pos + 10))
        } else if pos >= len - 10 {
            format!("...\"{}\"", part(pos - 10, len))
        } else {
            format!("...\"{}\"...", part(pos - 10, pos + 10))
        };
        let token = String::from_utf16_lossy(&[token]);
        format!("Unexpected token '{token}', {context} is not valid JSON")
    }
}

/// Turns what `serde_json` read into what `JSON.parse` would have given.
pub fn as_javascript(value: &mut Value) {
    match value {
        Value::Number(number) => {
            if let Some(x) = number.as_f64() {
                *value = json_number(x);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(as_javascript),
        Value::Object(map) => {
            map.values_mut().for_each(as_javascript);
            js_key_order(map);
        }
        _ => {}
    }
}

/// `JSON.parse(text)`; the error is the message V8 puts on its `SyntaxError`.
pub fn json_parse(text: &str) -> Result<Value, String> {
    // `serde_json` is several times faster. What it refuses goes to the parser below, which words
    // the error and reads lone surrogates, numbers out of range and deep nesting.
    if let Ok(mut value) = serde_json::from_str(text) {
        as_javascript(&mut value);
        return Ok(value);
    }
    let mut parser = JsonParser {
        units: text.encode_utf16().collect(),
        pos: 0,
    };
    let result = parser.value(0).and_then(|value| {
        parser.skip_space();
        if parser.pos < parser.units.len() {
            return Err(JsonFault::At(
                "Unexpected non-whitespace character after JSON",
                parser.pos,
            ));
        }
        Ok(value)
    });
    result.map_err(|fault| parser.message(fault))
}
