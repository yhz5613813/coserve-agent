"""Compare static driver uses. Never import, compile to bytecode or run part code.

Keep existing call slots and simple intermediate bindings, allowing more uses
and outer operations. This is a regression guard, not a proof of geometry:
dynamic dispatch, arbitrary control flow and interprocedural data flow are
outside its scope. The caller checks declared values, units and publication.
"""
import ast
from collections import Counter, defaultdict
import json
import sys


def targets(node):
    if isinstance(node, ast.Name):
        yield node.id
    elif isinstance(node, (ast.Tuple, ast.List)):
        for item in node.elts:
            yield from targets(item)
    elif isinstance(node, ast.Starred):
        yield from targets(node.value)


def label(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    return ""


def dump(node):
    return ast.dump(node, include_attributes=False)


class Index(ast.NodeVisitor):
    """Collect lexical bindings first, including locals assigned after a read."""

    def __init__(self, source):
        tree = ast.parse(source.lstrip("\ufeff"))
        self.parent = {child: n for n in ast.walk(tree) for child in ast.iter_child_nodes(n)}
        self.scope = ()
        self.at = {}
        self.bound = defaultdict(list)
        self.locals = defaultdict(set)
        self.global_names = defaultdict(set)
        self.nonlocal_names = defaultdict(set)
        self.loads = defaultdict(list)
        self.writes = defaultdict(list)
        self.paths = []
        self.visit(tree)
        for node, scope in self.at.items():
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
                self.loads[self.key(scope, node.id)].append(node)
        for scope, names in self.bound.items():
            for name, node in names:
                self.writes[self.key(scope, name)].append(node)

    def key(self, scope, name):
        while scope:
            if name in self.global_names[scope]:
                return (), name
            if name not in self.nonlocal_names[scope] and name in self.locals[scope]:
                break
            scope = scope[:-1]
            while scope and scope[-1][0] == "ClassDef":
                scope = scope[:-1]
        return scope, name

    def bind(self, name, node):
        if name:
            self.bound[self.scope].append((name, node))
            self.locals[self.scope].add(name)

    def visit_If(self, node):
        if isinstance(node.test, ast.Constant):
            for stmt in node.body if node.test.value else node.orelse:
                self.visit(stmt)
        else:
            self.generic_visit(node)

    def visit_Name(self, node):
        self.at[node] = self.scope
        if not isinstance(node.ctx, ast.Load):
            self.bind(node.id, node)

    def visit_Constant(self, node):
        if isinstance(node.value, str) and node.value.endswith(".parameters.json"):
            self.paths.append(node)
            self.at[node] = self.scope

    def visit_Global(self, node):
        self.global_names[self.scope].update(node.names)

    def visit_Nonlocal(self, node):
        self.nonlocal_names[self.scope].update(node.names)

    def visit_alias(self, node):
        self.bind(node.asname or node.name.split(".")[0], node)

    def visit_capture(self, node):
        self.bind(getattr(node, "name", None) or getattr(node, "rest", None), node)
        self.generic_visit(node)

    visit_ExceptHandler = visit_MatchAs = visit_MatchStar = visit_MatchMapping = visit_capture

    def visit_function(self, node):
        name = getattr(node, "name", "")
        self.bind(name, node)
        for expr in getattr(node, "decorator_list", []):
            self.visit(expr)
        args = getattr(node, "args", None)
        if args:
            for expr in args.defaults + args.kw_defaults:
                if expr:
                    self.visit(expr)
        else:
            for expr in node.bases + node.keywords:
                self.visit(expr)
        self.scope += ((type(node).__name__, name),)
        if args:
            for arg in args.posonlyargs + args.args + args.kwonlyargs + [args.vararg, args.kwarg]:
                if arg:
                    self.bind(arg.arg, arg)
        for stmt in node.body if isinstance(node.body, list) else [node.body]:
            self.visit(stmt)
        self.scope = self.scope[:-1]

    visit_FunctionDef = visit_AsyncFunctionDef = visit_ClassDef = visit_Lambda = visit_function

    def visit_comp(self, node):
        # The first iterable is evaluated in the enclosing scope.
        self.visit(node.generators[0].iter)
        self.scope += ((type(node).__name__, id(node)),)
        for i, gen in enumerate(node.generators):
            if i:
                self.visit(gen.iter)
            self.visit(gen.target)
            for expr in gen.ifs:
                self.visit(expr)
        for field in ("key", "value", "elt"):
            if hasattr(node, field):
                self.visit(getattr(node, field))
        self.scope = self.scope[:-1]

    visit_ListComp = visit_SetComp = visit_GeneratorExp = visit_DictComp = visit_comp

    def visit_NamedExpr(self, node):
        self.visit(node.value)
        outer = self.scope
        while self.scope and isinstance(self.scope[-1][1], int):
            self.scope = self.scope[:-1]
        self.visit(node.target)
        self.scope = outer

    def declaration(self, name, line=None):
        # Prefer a module declaration to unrelated function-local literals.
        choices = []
        for key, writes in self.writes.items():
            if key[1] != name:
                continue
            for target in writes:
                stmt = self.parent.get(target)
                if (isinstance(stmt, (ast.Assign, ast.AnnAssign)) and isinstance(target, ast.Name)
                        and (line is None or target.lineno == line)):
                    choices.append(key)
        return ((), name) if ((), name) in choices else choices[0] if len(choices) == 1 else None

    def overwrite_count(self, key, side):
        count = 0
        for target in self.writes[key]:
            stmt = self.parent.get(target)
            # A post-operation on the existing result is an allowed addition.
            if isinstance(stmt, ast.Assign) and isinstance(stmt.value, ast.Call):
                call = stmt.value
                if label(call.func).lower() in ("chamfer", "fillet", "make_chamfer_rsolid", "make_fillet_rsolid"):
                    if any(isinstance(n, ast.Name) and n.id == key[1] for n in ast.walk(call)):
                        continue
            count += 1
        if side is not None:
            for load in self.loads[key]:
                sub = self.parent[load]
                if isinstance(sub, ast.Subscript) and sub.value is load and not isinstance(sub.ctx, ast.Load):
                    if not isinstance(sub.slice, ast.Constant) or sub.slice.value == side:
                        count += 1
        return count

    def uses(self, seeds, side=None):
        """Trace scalar aliases up to their consuming calls, not the resulting solids."""
        evidence = Counter()
        pending = list(seeds)
        seen = set()
        expanded = set()
        while pending:
            node = pending.pop()
            if node in seen:
                continue
            seen.add(node)
            scope = self.at[node]
            location = tuple(s for s in scope if not isinstance(s[1], int))
            origin = node.id if isinstance(node, ast.Name) else node.value
            base = (location, origin)
            child = node
            reader = False
            formula = None
            while child in self.parent:
                parent = self.parent[child]
                if isinstance(parent, ast.BinOp) and formula is None:
                    # Allow an outer feature around the old calculation (W*H - 1).
                    formula = dump(parent)
                if side is not None:
                    key = None
                    if isinstance(parent, ast.Subscript) and parent.value is child:
                        key = parent.slice
                    elif isinstance(parent, ast.Call) and label(parent.func) == "get" and parent.args:
                        key = parent.args[0]
                    if (isinstance(key, ast.Constant) and isinstance(key.value, str)
                            and key.value not in (side, "parameters", "name", "value")):
                        break
                if isinstance(parent, ast.Call):
                    fn = label(parent.func)
                    if fn in ("print", "debug", "info", "warning", "error", "repr"):
                        break
                    if parent.func is child:
                        slot = "receiver"
                    elif isinstance(child, ast.keyword):
                        slot = child.arg
                    else:
                        slot = parent.args.index(child)
                    if side is not None and fn in ("open", "read_bytes", "read_text"):
                        reader = True
                    # Preserve the dimension expression, not the other call arguments.
                    expr = child.value if isinstance(child, ast.keyword) else child
                    receiver = label(parent.func.value) if isinstance(parent.func, ast.Attribute) else ""
                    evidence[base + ("call", receiver, fn, slot, dump(expr))] += 1
                    if fn not in ("float", "int", "round", "abs", "min", "max", "sqrt", "radians",
                                  "Path", "with_suffix", "with_name", "open", "read_bytes", "read_text",
                                  "load", "loads", "get", "read", "decode", "tuple", "list", "dict"):
                        break
                if isinstance(parent, (ast.Assign, ast.AnnAssign, ast.NamedExpr, ast.withitem)):
                    if isinstance(parent, ast.Assign):
                        dest = parent.targets
                    elif isinstance(parent, ast.withitem):
                        dest = [parent.optional_vars]
                    else:
                        dest = [parent.target]
                    for target in dest:
                        for name in targets(target):
                            key = self.key(location, name)
                            evidence[base + ("alias", name, formula)] += 1
                            # A new write to an intermediate scalar can mask its old use.
                            # Do not count a later edit to the final result as a rebind.
                            uses = self.loads[key]
                            if key not in expanded:
                                if uses:
                                    evidence[("writes", key, self.overwrite_count(key, side))] += 1
                                expanded.add(key)
                                pending.extend(uses)
                    break
                if isinstance(parent, ast.Return):
                    evidence[base + ("return", formula)] += 1
                if isinstance(parent, ast.stmt):
                    break
                child = parent
            if reader:
                evidence[("reader",)] += 1
        return evidence


def conflicts(saved, candidate, names, sidecar, lines=()):
    requested = list(dict.fromkeys(names + sidecar))
    if not requested:
        return []
    try:
        before, after = Index(saved), Index(candidate)
        bad = set()
        locations = {name: (old, new) for name, old, new in lines}
        for name in names:
            old_line, new_line = locations.get(name, (None, None))
            key = before.declaration(name, old_line)
            if not key or len(before.writes[key]) != 1 or len(after.writes[key]) != 1:
                bad.add(name)
                continue
            new = after.writes[key][0]
            if ((new_line is not None and new.lineno != new_line)
                    or not isinstance(new, ast.Name) or not isinstance(after.parent[new], (ast.Assign, ast.AnnAssign))
                    or after.at[new] != key[0]):
                bad.add(name)
                continue
            if before.uses(before.loads[key]) - after.uses(after.loads[key]):
                bad.add(name)
        for name in sidecar:
            original = before.uses(before.paths, name)
            if not original[("reader",)] or original - after.uses(after.paths, name):
                bad.add(name)
        return [name for name in requested if name in bad]
    except (SyntaxError, ValueError, RecursionError):
        return requested


if __name__ == "__main__":
    request = json.loads(sys.stdin.buffer.read())
    print(json.dumps({"conflicts": conflicts(**request)}))
