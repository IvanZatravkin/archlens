#!/usr/bin/env python3
"""Check authored Python scripts for undefined names using only the standard library."""

import ast
import builtins
import symtable
import sys
from pathlib import Path

BUILTINS = frozenset(dir(builtins)) | frozenset(
    {
        '__annotations__', '__builtins__', '__cached__', '__doc__',
        '__file__', '__loader__', '__name__', '__package__', '__spec__',
    }
)
SCOPES = (
    ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda,
    ast.ClassDef, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp,
)


def outer_exprs(node):
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        args = node.args
        ann = [a.annotation for a in args.posonlyargs + args.args + args.kwonlyargs if a.annotation]
        return [*node.decorator_list, *args.defaults, *(d for d in args.kw_defaults if d), *ann, *([node.returns] if node.returns else [])]
    if isinstance(node, ast.ClassDef):
        return [*node.decorator_list, *node.bases, *(kw.value for kw in node.keywords)]
    if isinstance(node, ast.Lambda):
        return [*node.args.defaults, *(d for d in node.args.kw_defaults if d)]
    return [node.generators[0].iter]


def direct_loads(node):
    loads = []

    def visit(cur):
        for child in ast.iter_child_nodes(cur):
            if isinstance(child, SCOPES):
                for expr in outer_exprs(child):
                    visit(expr)
                continue
            if isinstance(child, ast.Name) and isinstance(child.ctx, ast.Load):
                loads.append((child.lineno, child.col_offset + 1, child.id))
            visit(child)

    visit(node)
    return loads


def check_file(file_path):
    source = Path(file_path).read_text(encoding='utf-8')
    try:
        tree = ast.parse(source, filename=str(file_path))
    except SyntaxError as error:
        return [f'{file_path}:{error.lineno or 1}:{error.offset or 1}: syntax error: {error.msg}']
    if any(isinstance(n, ast.ImportFrom) and any(a.name == '*' for a in n.names) for n in ast.walk(tree)):
        return []

    table = symtable.symtable(source, str(file_path), 'exec')
    defined = {s.get_name() for s in table.get_symbols() if s.is_assigned() or s.is_imported() or s.is_namespace()}
    queue = [table]
    while queue:
        cur = queue.pop()
        for sym in cur.get_symbols():
            if sym.is_declared_global() and sym.is_assigned():
                defined.add(sym.get_name())
        queue.extend(cur.get_children())

    loads_by_line = {}
    for node in ast.walk(tree):
        if isinstance(node, SCOPES):
            line = 0 if isinstance(node, ast.Module) else getattr(node, 'lineno', 0)
            loads_by_line.setdefault(line, []).extend(direct_loads(node))

    findings = []

    def walk(cur):
        undef = {
            s.get_name()
            for s in cur.get_symbols()
            if s.is_referenced()
            and not (s.is_local() or s.is_parameter() or s.is_imported() or s.is_free())
            and not (s.is_assigned() and cur.get_type() == 'module')
            and s.get_name() not in defined
            and s.get_name() not in BUILTINS
        }
        if undef:
            scope_line = 0 if cur.get_type() == 'module' else cur.get_lineno()
            matched = sorted((ln, col, nm) for ln, col, nm in loads_by_line.get(scope_line, []) if nm in undef)
            seen = set()
            for ln, col, nm in matched:
                seen.add(nm)
                findings.append(f"{file_path}:{ln}:{col}: undefined name '{nm}'")
            for nm in sorted(undef - seen):
                findings.append(f"{file_path}:{max(scope_line, 1)}:1: undefined name '{nm}'")
        for child in cur.get_children():
            walk(child)

    walk(table)
    return sorted(set(findings))


def main(argv):
    errors = [err for path in argv for err in check_file(path)]
    for err in errors:
        print(err, file=sys.stderr)
    return 1 if errors else 0


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1:]))
