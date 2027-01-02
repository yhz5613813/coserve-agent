"""Check references in a pinned Python entry without importing or running it."""

import ast
from collections import Counter
import hashlib
import io
import re
import sys
import tokenize
import warnings


def parse(source):
    # The checker returns a single result over combined stdout and stderr.
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", SyntaxWarning)
        warnings.simplefilter("ignore", DeprecationWarning)
        return ast.parse(source)


def other_bindings(node):
    """Names bound without ast.Name, or None for an opaque import."""
    if isinstance(node, (ast.Import, ast.ImportFrom)):
        if isinstance(node, ast.ImportFrom) and (node.level or node.module == "__main__"):
            return None
        names = []
        for alias in node.names:
            module = (node.module if isinstance(node, ast.ImportFrom) else alias.name).split(".")[0]
            if module not in sys.stdlib_module_names and module not in ("cadflow", "gmsh", "numpy", "OCP"):
                return None
            names.append(alias.asname or alias.name.split(".")[0])
        return names
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.ExceptHandler, ast.MatchAs, ast.MatchStar)):
        return (node.name,)
    if isinstance(node, ast.arg):
        return (node.arg,)
    if isinstance(node, ast.MatchMapping):
        return (node.rest,)
    if isinstance(node, (ast.Global, ast.Nonlocal)):
        return node.names
    return ()


def unreferenced(source):
    """Return one-based lines for plain module literals with no other occurrence.

    The caller intersects these with editable declarations. Any read (including
    a formula or alias), shadow or rebinding removes the name from consideration.
    Calls such as cad.var may register a value even without a later Python read.
    """
    tree = parse(source)
    occurrences = Counter()
    for node in ast.walk(tree):
        if isinstance(node, ast.Name):
            if node.id in ("globals", "locals", "vars", "eval", "exec", "__import__", "__builtins__"):
                return []
            occurrences[node.id] += 1
        elif isinstance(node, ast.Attribute) and node.attr in ("__dict__", "f_globals", "f_locals", "modules", "globals", "locals", "eval", "exec"):
            return []
        elif isinstance(node, ast.ImportFrom) and node.module == "builtins":
            return []
        else:
            names = other_bindings(node)
            if names is None or "*" in names:
                return []
            occurrences.update(names)

    lines = []
    for node in tree.body:
        if not isinstance(node, ast.Assign) or len(node.targets) != 1 or not isinstance(node.targets[0], ast.Name):
            continue
        value = node.value
        if isinstance(value, ast.UnaryOp) and isinstance(value.op, ast.USub):
            value = value.operand
        if isinstance(value, ast.Constant) and type(value.value) in (int, float) and occurrences[node.targets[0].id] == 1:
            lines.append(node.lineno)
    return lines


def check(source, name, line):
    tree = parse(source)
    declaration = next((node for node in tree.body if isinstance(node, ast.Assign) and node.lineno == line), None)
    if not declaration or len(declaration.targets) != 1:
        return "binding"
    target = declaration.targets[0]
    if not isinstance(target, ast.Name) or target.id != name:
        return "binding"
    value = declaration.value
    if isinstance(value, ast.Call) and isinstance(value.func, ast.Attribute) and value.func.attr == "var" and len(value.args) >= 2:
        value = value.args[1]
    if isinstance(value, ast.UnaryOp) and isinstance(value.op, ast.USub):
        value = value.operand
    if not isinstance(value, ast.Constant) or type(value.value) not in (int, float):
        return "binding"

    # Only real standalone comments can start a feature. A dedent, another
    # section or a new definition ends the scope of its marker.
    markers = {}
    marker = None
    for token in tokenize.generate_tokens(io.StringIO(source).readline):
        row, col = token.start
        if token.type == tokenize.COMMENT and not token.line[:col].strip() and re.match(r"#\s*-{4}", token.string):
            marker = row if re.fullmatch(r"# ---- feature: .+? ----\s*", token.string) else None
            indent = col
        elif token.type not in (tokenize.COMMENT, tokenize.NL, tokenize.NEWLINE, tokenize.INDENT, tokenize.DEDENT):
            if marker and (col < indent or token.string in ("def", "class") or (col == 0 and token.string == "@")):
                marker = None
            markers[row] = marker

    uses = set()
    for node in ast.walk(tree):
        names = other_bindings(node)
        if names is None:
            return "import"
        if "*" in names or name in names:
            return "binding"
        if not isinstance(node, ast.Name) or node is target:
            continue
        if node.id in ("globals", "locals", "vars", "eval", "exec", "__import__"):
            return "scope"
        if node.id != name:
            continue
        if not isinstance(node.ctx, ast.Load):
            return "binding"
        if node.lineno <= line or not markers.get(node.lineno):
            return "scope"
        uses.add(markers[node.lineno])
    return ",".join(map(str, sorted(uses)))


path, digest, *args = sys.argv[1:]
with open(path, "rb") as entry:
    raw = entry.read(2 * 1024 * 1024 + 1)
if hashlib.sha256(raw).hexdigest() != digest:
    print("changed")
else:
    encoding, _ = tokenize.detect_encoding(io.BytesIO(raw).readline)
    if encoding not in ("utf-8", "utf-8-sig"):
        print("encoding")
    else:
        source = raw.decode("utf-8-sig").replace("\r\n", "\n")
        if args == ["--unreferenced"]:
            print(unreferenced(source))
        else:
            name, line = args
            print(check(source, name, int(line)))
