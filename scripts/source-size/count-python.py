import ast
import io
import json
import sys
import tokenize


def count_source(source, path):
    tree = ast.parse(source, filename=path)
    rows = set()
    ignored = {
        tokenize.COMMENT,
        tokenize.INDENT,
        tokenize.DEDENT,
        tokenize.NL,
        tokenize.NEWLINE,
        tokenize.ENDMARKER,
    }
    for token in tokenize.generate_tokens(io.StringIO(source).readline):
        if token.type in ignored:
            continue
        for offset, part in enumerate(token.string.split("\n")):
            if part.strip():
                rows.add(token.start[0] + offset)
    functions = []
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            decorators = getattr(node, "decorator_list", [])
            start = min([node.lineno, *(decorator.lineno for decorator in decorators)])
            end = node.end_lineno or start
            functions.append(
                {
                    "name": getattr(node, "name", "<lambda>"),
                    "line": start,
                    "lines": sum(start <= row <= end for row in rows),
                }
            )
    functions.sort(key=lambda item: (item["line"], item["name"]))
    return {"lines": len(rows), "functions": functions}


def main():
    path = sys.argv[1]
    source = sys.stdin.read()
    try:
        result = count_source(source, path)
    except (IndentationError, SyntaxError, tokenize.TokenError) as error:
        line = getattr(error, "lineno", None) or (error.args[1][0] if len(error.args) > 1 and isinstance(error.args[1], tuple) else 1)
        print(f"{path}:{line}: Python parse failed: {error}", file=sys.stderr)
        return 2
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
