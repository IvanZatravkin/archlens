// One snippet per behaviour of highlight.js that could plausibly differ in the port.
'use strict';
module.exports = [
    // Ruby: heredocs close only on their own word; shebang only at the start; symbols, classes.
    ['ruby', '#!/usr/bin/env ruby\nclass Foo < Bar\n  def baz?(a, b: 1)\n    <<~SQL\n      END of it\n    SQL\n    :sym\n  end\nend\n'],
    ['ruby', 'x = <<-ONE\n  TWO\n  ONE\nputs "a #{x} b" # TODO: note this now\n  #!/usr/bin/ruby\n'],
    ['go', 'package main\nimport "fmt"\nfunc (s *S) Run(n int) error {\n\tfmt.Printf(`%d`, 0x1F) // the end of it\n\treturn nil\n}\n'],
    ['java', 'package a.b;\n@Deprecated\npublic final class A<T> extends B {\n  record P(int x) {}\n  String s = """\n    text "q"\n    """;\n  long n = 1_000L;\n}\n'],
    // JSX against generics and comparisons.
    ['javascript', 'const a = <div x="1">{y < 2}</div>;\nconst b = <T,>(x) => x;\nif (a <b> c) {}\nconst c = <br/>;\n'],
    ['typescript', 'function f<T extends keyof X>(a: Array<Array<number>>): void {}\nconst g = <From extends string>() => 1;\n'],
    // Template sub-languages, and a keyword after a dot.
    ['javascript', 'const s = css`a { color: red }`;\nconst h = html`<p class="x">${a.class}</p>`;\nfoo.if(1); import.meta;\n'],
    ['typescript', '#!/usr/bin/env node\n"use strict";\nexport interface A { b?: string; c: /re\\/x/g }\n'],
    // Sub-language chosen by relevance, and one continued across chunks.
    ['xml', '<!DOCTYPE html>\n<html><style>a { color: #fff }</style>\n<script type="module">const x = `${1}`;</script>\n<script>  </script><?php x ?></html>\n'],
    ['markdown', '# Title\n\n*a* **b** <span a="1">x</span> <div>\n```\ncode\n```\n- [l](http://x "t")\n'],
    ['css', '@media (min-width: 1px) { A.b:hover::after { COLOR: #ABC !important; width: calc(1px + var(--x)) } }\n'],
    ['yaml', 'a: !!str &x |\n  block\nb: <%= ruby_code %>\nc: [1, "two", null, TRUE]\n'],
    ['json', '{"a": [1.5e3, true, null], "b\\"c": "\'"} // comment\n'],
    ['python', '@dec\ndef ƒ(a: int = 0x1F) -> None:\n    return f"{a!r:>{10}}" rb\'x\' if 1 else 2\n>>> print(1)\n'],
    ['rust', 'fn main<\'a>() { let s = r##"a "# b"##; let c = b\'\\n\'; println!("{}", 1_000u64); }\n#[derive(Debug)] struct S;\n'],
    // Line ends highlight.js sees that Rust's anchors do not.
    ['javascript', '// one\r\nlet a = 1; // two\u2028let b = 2;\n'],
    ['typescript', ''],
];
