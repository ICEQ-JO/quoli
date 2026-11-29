import type { Node } from "web-tree-sitter";
import type { CodeTable } from "../../shared/model.ts";
import type { FileFacts } from "./extract.ts";
import { literal } from "./routes.ts";

const args = (n: Node | null | undefined) => n?.childForFieldName("arguments")?.namedChildren ?? [];
const option = (n: Node, name: string) =>
  args(n)
    .find((a) => a.type === "keyword_argument" && a.childForFieldName("name")?.text === name)
    ?.childForFieldName("value");
const truth = (n: Node | null | undefined) => n?.text === "True";
const key = (n: Node | null | undefined) =>
  n?.type === "identifier" || n?.type === "property_identifier" ? n.text : literal(n);

/** Imported ORM declarations only; retain schema names, never defaults or credentials. */
export function ormTables(root: Node, facts: FileFacts): CodeTable[] {
  // shortcut: direct local declarations only; add cross-file ORM bindings when expanding coverage.
  const imported = new Map<string, string>();
  for (const imp of facts.imports)
    for (const b of imp.bindings)
      imported.set(b.local, `${imp.spec}.${b.name ?? ""}`.replace(/\.$/, ""));
  const qualified = (n: Node | null | undefined) => {
    const name = n?.text ?? "";
    const [head, ...rest] = name.split(".");
    return [imported.get(head) ?? "", ...rest].filter(Boolean).join(".");
  };
  const tables: CodeTable[] = [];
  const table = (n: Node, name: string, source: string, model: string): CodeTable => ({
    id: `${facts.path}#table:${name}:${n.startPosition.row + 1}`,
    name,
    source,
    model,
    file: facts.path,
    line: n.startPosition.row + 1,
    columns: [],
  });
  if (facts.lang === "python") {
    const bases = new Set<string>();
    for (const n of root.descendantsOfType("assignment")) {
      const right = n.childForFieldName("right");
      if (
        /^sqlalchemy\.(?:orm|ext\.declarative)\.declarative_base$/.test(
          qualified(right?.childForFieldName("function")),
        )
      )
        bases.add(n.childForFieldName("left")?.text ?? "");
    }
    for (const cls of root.descendantsOfType("class_definition")) {
      const supers = cls.childForFieldName("superclasses")?.namedChildren ?? [];
      if (supers.some((s) => qualified(s) === "sqlalchemy.orm.DeclarativeBase"))
        bases.add(cls.childForFieldName("name")?.text ?? "");
    }
    for (const cls of root.descendantsOfType("class_definition")) {
      const supers = cls.childForFieldName("superclasses")?.namedChildren ?? [];
      const django = supers.some((s) => qualified(s) === "django.db.models.Model");
      if (!django && !supers.some((s) => bases.has(s.text))) continue;
      const body = cls.childForFieldName("body");
      const fields =
        body?.namedChildren.flatMap((n) =>
          n.type === "expression_statement" ? n.namedChildren : [],
        ) ?? [];
      const model = cls.childForFieldName("name")?.text ?? "";
      const meta = body?.namedChildren.find(
        (n) => n.type === "class_definition" && n.childForFieldName("name")?.text === "Meta",
      );
      const metaFields = meta?.childForFieldName("body")?.descendantsOfType("assignment") ?? [];
      if (
        django &&
        metaFields.some(
          (n) =>
            n.childForFieldName("left")?.text === "abstract" && truth(n.childForFieldName("right")),
        )
      )
        continue;
      const nameNode = (django ? metaFields : fields).find(
        (n) => n.childForFieldName("left")?.text === (django ? "db_table" : "__tablename__"),
      );
      const name = literal(nameNode?.childForFieldName("right"));
      if (!django && !name) continue;
      const t = table(cls, name ?? model, django ? "Django" : "SQLAlchemy", model);
      if (!name) t.nameIsModel = true;
      for (const n of fields) {
        const field = n.childForFieldName("left");
        const call = n.childForFieldName("right");
        if (field?.type !== "identifier" || call?.type !== "call") continue;
        const fn = qualified(call.childForFieldName("function"));
        if (
          django
            ? !/^django\.db\.models\.(?:\w+Field|ForeignKey)$/.test(fn) ||
              fn.endsWith(".ManyToManyField")
            : !/^sqlalchemy\.(?:Column|orm\.mapped_column)$/.test(fn)
        )
          continue;
        const fk = django && /\.(ForeignKey|OneToOneField)$/.test(fn);
        const fkCall = !django
          ? args(call).find(
              (a) => qualified(a.childForFieldName("function")) === "sqlalchemy.ForeignKey",
            )
          : null;
        const ref = literal(args(fkCall)[0]);
        const dot = ref?.lastIndexOf(".") ?? -1;
        const target = fk
          ? (literal(args(call)[0]) ??
            (args(call)[0]?.type === "identifier" ? args(call)[0].text : null))
          : null;
        const typeNode = args(call).find(
          (a) =>
            /^sqlalchemy\.(?:types\.)?[A-Z]/.test(
              qualified(a.type === "call" ? a.childForFieldName("function") : a),
            ) && qualified(a.childForFieldName("function")) !== "sqlalchemy.ForeignKey",
        );
        t.columns.push({
          modelField: field.text,
          name:
            literal(django ? option(call, "db_column") : args(call)[0]) ??
            (fk ? `${field.text}_id` : field.text),
          type: django
            ? (fn.split(".").at(-1) ?? null)
            : typeNode
              ? (qualified(
                  typeNode.type === "call" ? typeNode.childForFieldName("function") : typeNode,
                )
                  .split(".")
                  .at(-1) ?? null)
              : null,
          pk: truth(option(call, "primary_key")),
          unique: truth(option(call, "unique")) || fn.endsWith(".OneToOneField"),
          references: target
            ? {
                table: target === "self" ? model : target,
                column: literal(option(call, "to_field")),
              }
            : ref && dot > 0
              ? { table: ref.slice(0, dot), column: ref.slice(dot + 1) }
              : null,
        });
      }
      tables.push(t);
    }
  } else if (facts.lang !== "go") {
    for (const n of root.descendantsOfType("variable_declarator")) {
      const call = n.childForFieldName("value");
      const fn = qualified(call?.childForFieldName("function"));
      if (!/^drizzle-orm\/(?:pg|mysql|sqlite)-core\.(?:pgTable|mysqlTable|sqliteTable)$/.test(fn))
        continue;
      const name = literal(args(call)[0]);
      const columns = args(call)[1];
      const model = n.childForFieldName("name");
      if (!name || columns?.type !== "object" || model?.type !== "identifier") continue;
      const t = table(n, name, "Drizzle", model.text);
      for (const pair of columns.namedChildren) {
        const field = key(pair.childForFieldName("key"));
        let value = pair.childForFieldName("value");
        let pk = false,
          unique = false;
        let references: CodeTable["columns"][number]["references"] = null;
        while (
          value?.type === "call_expression" &&
          value.childForFieldName("function")?.type === "member_expression"
        ) {
          const fn = value.childForFieldName("function");
          const method = fn?.childForFieldName("property")?.text;
          pk ||= method === "primaryKey";
          unique ||= method === "unique";
          if (method === "references") {
            const body = args(value)[0]?.childForFieldName("body");
            const object = body?.childForFieldName("object");
            const column = body?.childForFieldName("property");
            if (body?.type === "member_expression" && object?.type === "identifier" && column)
              references = { table: object.text, column: column.text };
          }
          value = fn?.childForFieldName("object") ?? null;
        }
        const type = qualified(value?.childForFieldName("function"));
        if (!field || !/^drizzle-orm\/(?:pg|mysql|sqlite)-core\.\w+$/.test(type)) continue;
        t.columns.push({
          modelField: field,
          name: literal(args(value)[0]) ?? field,
          type: type.split(".").at(-1) ?? null,
          pk,
          unique,
          references,
        });
      }
      tables.push(t);
    }
  }
  return tables;
}

/** Prisma's declarative grammar: model fields and explicit physical-name mappings. */
export function prismaTables(text: string, file: string): CodeTable[] {
  const clean = text.replace(
    /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (m, str) => str ?? m.replace(/[^\n]/g, " "),
  );
  const masked = clean.replace(/"(?:\\.|[^"\\])*"/g, (m) => " ".repeat(m.length));
  const tables: CodeTable[] = [];
  const relations: { table: CodeTable; model: string; fields: string[]; targets: string[] }[] = [];
  const enums = new Set([...masked.matchAll(/\benum\s+(\w+)\s*\{/g)].map((m) => m[1]));
  const maskStrings = (s: string) => s.replace(/"(?:\\.|[^"\\])*"/g, (m) => " ".repeat(m.length));
  const mapped = (s: string, block = false) => {
    const directive = new RegExp(`${block ? "@@" : "(?<!@)@"}map\\(`).exec(maskStrings(s));
    return directive
      ? /^\s*"([^"\\]*)"\s*\)/.exec(s.slice(directive.index + directive[0].length))?.[1]
      : undefined;
  };
  const names = (s: string) =>
    s
      .split(",")
      .map((n) => n.trim())
      .filter((n) => /^\w+$/.test(n));
  for (const m of masked.matchAll(/\bmodel\s+(\w+)\s*\{([^{}]*)\}/g)) {
    const body = clean.slice(m.index + m[0].indexOf("{") + 1, m.index + m[0].length - 1);
    const name = mapped(body, true) ?? m[1];
    const line = clean.slice(0, m.index).split("\n").length;
    const t: CodeTable = {
      id: `${file}#table:${name}:${line}`,
      name,
      model: m[1],
      source: "Prisma",
      file,
      line,
      columns: [],
    };
    for (const field of body.matchAll(
      /^[\t ]*(\w+)[\t ]+(\w+)(\[\]|\?)?([^\n]*(?:\n(?![\t ]*\w+[\t ]+\w+|[\t ]*@@)[^\n]*)*)/gm,
    )) {
      const attrs = field[4];
      const directives = maskStrings(attrs);
      if (/@relation\s*\(/.test(directives)) {
        const local = /fields\s*:\s*\[([^\]]*)\]/.exec(directives);
        const target = /references\s*:\s*\[([^\]]*)\]/.exec(directives);
        if (local && target)
          relations.push({
            table: t,
            model: field[2],
            fields: names(local[1]),
            targets: names(target[1]),
          });
      }
      if (
        !enums.has(field[2]) &&
        !/^(String|Boolean|Int|BigInt|Float|Decimal|DateTime|Json|Bytes|Unsupported)$/.test(
          field[2],
        )
      )
        continue;
      t.columns.push({
        modelField: field[1],
        name: mapped(attrs) ?? field[1],
        type: `${field[2]}${field[3] === "[]" ? "[]" : ""}`,
        pk: /(?<!@)@id\b/.test(directives),
        unique: /(?<!@)@unique\b/.test(directives),
        references: null,
      });
    }
    for (const group of maskStrings(body).matchAll(/@@(id|unique)\(\s*\[([^\]]*)\]/g))
      for (const field of names(group[2])) {
        const c = t.columns.find((c) => c.modelField === field);
        if (c && group[1] === "id") c.pk = true;
        // A multi-column unique constraint does not make each column unique.
        if (c && group[1] === "unique" && names(group[2]).length === 1) c.unique = true;
      }
    tables.push(t);
  }
  for (const r of relations)
    if (r.fields.length === r.targets.length)
      r.fields.forEach((field, i) => {
        const c = r.table.columns.find((c) => c.modelField === field);
        if (c) c.references = { table: r.model, column: r.targets[i] };
      });
  return tables;
}

/** Resolve only unique schema targets; no guessed cross-project relationship. */
export function resolveSchema(tables: CodeTable[]) {
  for (const t of tables)
    for (const c of t.columns) {
      const ref = c.references;
      if (!ref) continue;
      const matches = tables.filter(
        (other) => other.name === ref.table || other.model === ref.table,
      );
      const local = matches.filter((other) => other.file === t.file);
      const candidates = local.length ? local : matches;
      if (candidates.length !== 1) continue;
      const target = candidates[0];
      if (ref.column)
        ref.column = target.columns.find((c) => c.modelField === ref.column)?.name ?? ref.column;
      else {
        const pk = target.columns.filter((c) => c.pk);
        if (pk.length === 1) ref.column = pk[0].name;
      }
      ref.table = target.name;
    }
}
