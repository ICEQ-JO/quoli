import type { Node } from "web-tree-sitter";
import type { Lang } from "./extract.ts";
import { literal, type routeFacts } from "./routes.ts";

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "ALL"]);

/** Additional declaration forms; never execute project code to discover endpoints. */
export function entrypoints(
  root: Node,
  file: string,
  lang: Lang,
  out: ReturnType<typeof routeFacts>,
) {
  const add = (
    node: Node,
    method: string,
    path: string,
    framework: string,
    handler?: Node,
    receiver = framework,
    surface: "http" | "page" = "http",
  ) => {
    const line = node.startPosition.row + 1;
    const id = `${file}#route:${method}:${line}:${node.startPosition.column}`;
    if (!out.routers.some((r) => r.name === receiver))
      out.routers.push({ name: receiver, framework, prefix: framework === "django" ? null : "" });
    out.routes.push({
      id,
      receiver,
      method,
      path,
      framework,
      file,
      line,
      handler: null,
      basis: framework === "nextjs" ? "inferred" : "derived",
      ...(surface === "page" ? { surface } : {}),
    });
    if (!handler) return;
    if (
      ["arrow_function", "function_expression", "func_literal", "class_expression"].includes(
        handler.type,
      )
    ) {
      const name = `${method} ${path} handler @${line}:${node.startPosition.column}`;
      out.inline.set(handler.startIndex, name);
      out.refs.push({ owner: id, name, line, kind: "route" });
    } else if (handler.type === "identifier")
      out.refs.push({ owner: id, name: handler.text, line, kind: "route" });
    else if (
      [
        "function_declaration",
        "generator_function_declaration",
        "function_definition",
        "class_declaration",
      ].includes(handler.type)
    ) {
      const name = handler.childForFieldName("name");
      if (name) out.refs.push({ owner: id, name: name.text, line, kind: "route" });
      else {
        const inline = `${method} ${path} handler @${line}:${node.startPosition.column}`;
        out.inline.set(handler.startIndex, inline);
        out.refs.push({ owner: id, name: inline, line, kind: "route" });
      }
    } else if (["attribute", "selector_expression"].includes(handler.type)) {
      const object = handler.childForFieldName("object") ?? handler.childForFieldName("operand");
      const name = handler.childForFieldName("attribute") ?? handler.childForFieldName("field");
      if (object?.type === "identifier" && name)
        out.refs.push({ owner: id, name: name.text, object: object.text, line, kind: "route" });
    }
  };

  if (lang === "go") {
    const packages = new Map<string, "gin" | "chi">();
    for (const imp of root.descendantsOfType("import_spec")) {
      const path = imp.childForFieldName("path")?.text.slice(1, -1);
      const fw =
        path === "github.com/gin-gonic/gin"
          ? "gin"
          : /^github\.com\/go-chi\/chi(?:\/v\d+)?$/.test(path ?? "")
            ? "chi"
            : null;
      const alias = imp.childForFieldName("name")?.text ?? fw;
      if (fw && alias && !["_", "."].includes(alias)) packages.set(alias, fw);
    }
    const declarations = root.descendantsOfType(["short_var_declaration", "var_spec"]);
    const bindings = new Map<
      number,
      { receiver: string; framework: string; prefix: string | null }
    >();
    const scope = (n: Node): Node | null => {
      let p = n.parent;
      while (p && !["block", "source_file"].includes(p.type)) p = p.parent;
      return p;
    };
    const lookup = (n: Node, name: string) => {
      for (let s = scope(n); s; s = scope(s)) {
        // A parameter shadows outer routers even if it happens to have the same name.
        if (
          s.parent
            ?.childForFieldName("parameters")
            ?.descendantsOfType("identifier")
            .some((p) => p.text === name)
        )
          return null;
        const d = declarations.findLast(
          (d) =>
            d.startIndex < n.startIndex &&
            scope(d)?.id === s.id &&
            (d.childForFieldName("left")?.namedChild(0)?.text ??
              d.childForFieldName("name")?.text) === name,
        );
        if (d) return bindings.get(d.startIndex) ?? null;
      }
      return null;
    };
    for (const d of declarations) {
      const name = d.childForFieldName("left")?.namedChild(0) ?? d.childForFieldName("name");
      const value =
        d.childForFieldName("right")?.namedChild(0) ?? d.childForFieldName("value")?.namedChild(0);
      const fn = value?.childForFieldName("function");
      if (name?.type !== "identifier" || fn?.type !== "selector_expression") continue;
      const object = fn.childForFieldName("operand")?.text ?? "";
      const method = fn.childForFieldName("field")?.text;
      const fw = packages.get(object);
      const parent = lookup(d, object);
      if (
        (fw === "gin" && ["Default", "New"].includes(method ?? "")) ||
        (fw === "chi" && method === "NewRouter") ||
        (parent?.framework === "gin" && method === "Group")
      ) {
        const prefix = parent ? literal(value?.childForFieldName("arguments")?.namedChild(0)) : "";
        const binding = {
          receiver: `${name.text}@${d.startIndex}`,
          framework: fw ?? "gin",
          prefix:
            parent?.prefix === null || prefix === null ? null : `${parent?.prefix ?? ""}${prefix}`,
        };
        bindings.set(d.startIndex, binding);
        out.routers.push({
          name: binding.receiver,
          framework: binding.framework,
          prefix: binding.prefix,
        });
      }
    }
    for (const n of root.descendantsOfType("call_expression")) {
      const fn = n.childForFieldName("function");
      if (fn?.type !== "selector_expression") continue;
      const router = lookup(n, fn.childForFieldName("operand")?.text ?? "");
      const verb = fn.childForFieldName("field")?.text ?? "";
      const method = verb === "Any" || verb === "Handle" ? "ALL" : verb.toUpperCase();
      const args = n.childForFieldName("arguments")?.namedChildren ?? [];
      const path = literal(args[0]);
      if (router && METHODS.has(method) && path?.startsWith("/") && args.length >= 2)
        add(n, method, path, router.framework, args.at(-1), router.receiver);
    }
  } else if (lang === "python") {
    const paths = new Set<string>();
    for (const imp of root.descendantsOfType("import_from_statement")) {
      if (imp.childForFieldName("module_name")?.text !== "django.urls") continue;
      for (const n of imp.childrenForFieldName("name")) {
        const name = n.type === "aliased_import" ? n.childForFieldName("name")?.text : n.text;
        if (name === "path") paths.add(n.childForFieldName("alias")?.text ?? name);
      }
    }
    // Only urlpatterns declarations, not arbitrary calls to a similarly named helper.
    for (const assignment of root.descendantsOfType("assignment")) {
      if (assignment.childForFieldName("left")?.text !== "urlpatterns") continue;
      for (const n of assignment.childForFieldName("right")?.descendantsOfType("call") ?? []) {
        if (!paths.has(n.childForFieldName("function")?.text ?? "")) continue;
        const args = n.childForFieldName("arguments")?.namedChildren ?? [];
        const path = literal(args[0]);
        const classView =
          args[1]?.type === "call" &&
          args[1].childForFieldName("function")?.childForFieldName("attribute")?.text === "as_view";
        if (path !== null && (["identifier", "attribute"].includes(args[1]?.type) || classView))
          add(n, "ALL", `/${path}`, "django", classView ? undefined : args[1]);
      }
    }
  } else {
    // shortcut: Next app-router convention only; add config resolution before claiming global paths.
    const routeMatch = /(?:^|\/)(?:src\/)?app\/(.*)route\.[jt]s$/.exec(file);
    const pageMatch = /(?:^|\/)(?:src\/)?app\/(.*)page\.[jt]sx?$/.exec(file);
    const match = routeMatch ?? pageMatch;
    if (
      !match ||
      match[1]
        .split("/")
        .some((p) => p.startsWith("@") || p.startsWith("_") || /^\(\.{1,3}\)/.test(p))
    )
      return;
    const path = `/${match[1]
      .split("/")
      .filter((p) => p && !/^\([^)]*\)$/.test(p))
      .join("/")}`;
    if (pageMatch) {
      for (const exp of root.descendantsOfType("export_statement")) {
        const specClause = exp.namedChildren.find((c) => c.type === "export_clause");
        const hasDefaultSpec = specClause?.namedChildren.some(
          (s) =>
            s.type === "export_specifier" &&
            (s.childForFieldName("alias")?.text ?? s.childForFieldName("name")?.text) === "default",
        );
        if (!exp.children.some((c) => c.type === "default") && !hasDefaultSpec) continue;
        const decl = exp.childForFieldName("declaration");
        const value = exp.childForFieldName("value");
        if (decl) {
          if (
            [
              "function_declaration",
              "generator_function_declaration",
              "class_declaration",
            ].includes(decl.type)
          ) {
            add(exp, "PAGE", path, "nextjs", decl, "nextjs", "page");
            return;
          }
          if (decl.type === "lexical_declaration") {
            for (const n of decl.namedChildren) {
              const v = n.childForFieldName("value");
              if (
                v &&
                ["arrow_function", "function_expression", "class_expression"].includes(v.type)
              ) {
                add(exp, "PAGE", path, "nextjs", v, "nextjs", "page");
                return;
              }
            }
          }
          continue;
        }
        if (value) {
          if (
            ["arrow_function", "function_expression", "function", "class_expression"].includes(
              value.type,
            )
          ) {
            add(exp, "PAGE", path, "nextjs", value, "nextjs", "page");
            return;
          }
          if (value.type === "identifier") {
            add(exp, "PAGE", path, "nextjs", value, "nextjs", "page");
            return;
          }
          // Dynamic/unknown default export: keep the page entry, no resolvable handler.
          add(exp, "PAGE", path, "nextjs", undefined, "nextjs", "page");
          return;
        }
        if (exp.childForFieldName("source")) {
          add(exp, "PAGE", path, "nextjs", undefined, "nextjs", "page");
          return;
        }
        const spec = exp.namedChildren
          .find((c) => c.type === "export_clause")
          ?.namedChildren.find(
            (s) =>
              s.type === "export_specifier" &&
              (s.childForFieldName("alias")?.text ?? s.childForFieldName("name")?.text) ===
                "default",
          );
        if (spec) {
          const name = spec.childForFieldName("name");
          if (name) {
            add(exp, "PAGE", path, "nextjs", name, "nextjs", "page");
            return;
          }
        }
      }
      return;
    }
    for (const exp of root.descendantsOfType("export_statement")) {
      const decl = exp.childForFieldName("declaration");
      if (!decl) continue;
      for (const n of decl.type === "lexical_declaration" ? decl.namedChildren : [decl]) {
        const name = n.childForFieldName("name");
        const value = n.childForFieldName("value");
        if (
          name &&
          METHODS.has(name.text) &&
          name.text !== "ALL" &&
          (n.type === "function_declaration" ||
            ["arrow_function", "function_expression"].includes(value?.type ?? ""))
        )
          add(n, name.text, path, "nextjs", name);
      }
    }
  }
}
