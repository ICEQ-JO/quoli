import type { Node } from "web-tree-sitter";
import type { FileFacts } from "./extract.ts";

const CLASSES = new Set([
  "class_declaration",
  "class_specifier",
  "struct_specifier",
  "struct_item",
  "enum_item",
  "trait_item",
  "interface_declaration",
  "class",
  "module",
]);
const FUNCTIONS = new Set([
  "function_item",
  "function_definition",
  "method_declaration",
  "constructor_declaration",
  "method",
  "singleton_method",
]);

// shortcut: added languages bind calls within one file; add module binding with cross-file fixtures.
export function extractAdditional(facts: FileFacts, root: Node) {
  const module = `${facts.path}#<module>`;
  const stack: { node: Node; owner: string; scope: string }[] = [
    { node: root, owner: module, scope: "" },
  ];
  const seen = new Set<string>();
  const classes = new Set<string>();
  while (stack.length) {
    const item = stack.pop();
    if (!item) break;
    const { node: n, owner, scope } = item;
    const field = (name: string) => n.childForFieldName(name);
    let nextOwner = owner;
    let nextScope = scope;
    if (n.type === "impl_item") {
      nextScope = field("type")?.text ?? scope;
      classes.add(nextScope);
    }
    if (n.type === "namespace_definition" || n.type === "namespace_declaration") {
      const name = field("name")?.text;
      if (name) nextScope = scope ? `${scope}.${name}` : name;
    }
    let spec: string | undefined;
    if (n.type === "preproc_include") {
      const path = field("path");
      if (path?.type === "string_literal") spec = path.namedChild(0)?.text;
    } else if (n.type === "mod_item" && !field("body")) {
      const name = field("name")?.text;
      if (name) spec = name;
    } else if (n.type === "import_declaration" && facts.lang === "java") {
      spec = n.namedChildren.find((c) => c.type === "scoped_identifier")?.text;
    } else if (n.type === "call" && field("method")?.text === "require_relative") {
      const arg = field("arguments")?.namedChild(0);
      if (arg?.type === "string" && arg.namedChildren.every((c) => c.type === "string_content"))
        spec = arg.namedChild(0)?.text;
    } else if (
      [
        "require_expression",
        "require_once_expression",
        "include_expression",
        "include_once_expression",
      ].includes(n.type)
    ) {
      const arg = n.namedChild(0);
      if (
        arg &&
        ["string", "encapsed_string"].includes(arg.type) &&
        arg.namedChildren.every((c) => c.type === "string_content")
      )
        spec = arg.namedChild(0)?.text;
    } else if (n.type === "command" && ["source", "."].includes(field("name")?.text ?? "")) {
      const arg = n.childrenForFieldName("argument")[0];
      if (arg?.type === "word") spec = arg.text;
    }
    if (spec) facts.imports.push({ spec, bindings: [] });
    if (CLASSES.has(n.type) || FUNCTIONS.has(n.type)) {
      let name = field("name")?.text;
      if (!name && n.type === "function_definition") {
        let decl = field("declarator");
        while (decl?.childForFieldName("declarator")) decl = decl.childForFieldName("declarator");
        name = decl?.text.replace(/::/g, ".");
      }
      if (name) {
        const cls = CLASSES.has(n.type);
        const qualified = scope ? `${scope}.${name}` : name;
        if (cls) classes.add(qualified);
        const id = `${facts.path}#${qualified}`;
        if (!seen.has(id)) {
          seen.add(id);
          facts.symbols.push({
            id,
            file: facts.path,
            name: name.split(".").pop() ?? name,
            qualifiedName: qualified,
            kind: cls
              ? "class"
              : classes.has(qualified.split(".").slice(0, -1).join("."))
                ? "method"
                : "function",
            startLine: n.startPosition.row + 1,
            endLine: n.endPosition.row + 1,
            exported: false,
          });
        }
        nextOwner = id;
        nextScope = qualified;
        const body = field("body");
        if (body) stack.push({ node: body, owner: nextOwner, scope: nextScope });
        continue;
      }
    }
    let name: string | undefined;
    let object: string | null | undefined;
    if (["call_expression", "invocation_expression", "function_call_expression"].includes(n.type)) {
      const fn = field("function");
      if (fn && ["identifier", "name"].includes(fn.type)) name = fn.text;
      else if (fn) {
        name = (fn.childForFieldName("field") ?? fn.childForFieldName("name"))?.text;
        object =
          (fn.childForFieldName("value") ?? fn.childForFieldName("expression"))?.text ?? null;
      }
    } else if (
      ["method_invocation", "member_call_expression", "scoped_call_expression"].includes(n.type)
    ) {
      name = field("name")?.text;
      object = (field("object") ?? field("scope"))?.text;
    } else if (n.type === "call") {
      name = field("method")?.text;
      object = field("receiver")?.text;
    } else if (n.type === "command") {
      const command = field("name");
      if (command?.namedChildCount === 1 && command.namedChild(0)?.type === "word")
        name = command.text;
    }
    if (object === "$this") object = "this";
    if (name && /^[\w!?]+$/.test(name))
      facts.calls.push({ owner, name, object, line: n.startPosition.row + 1, kind: "call" });
    for (let i = n.namedChildCount - 1; i >= 0; i--) {
      const child = n.namedChild(i);
      if (child) stack.push({ node: child, owner: nextOwner, scope: nextScope });
    }
  }
}
