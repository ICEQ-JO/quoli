import type { Node } from "web-tree-sitter";
import type { FileFacts } from "./extract.ts";
import type { QueryFact } from "./sql.ts";

function importedFrom(facts: FileFacts): Map<string, string> {
  const out = new Map<string, string>();
  for (const imp of facts.imports)
    for (const b of imp.bindings)
      out.set(b.local, `${imp.spec}.${b.name ?? ""}`.replace(/\.$/, ""));
  return out;
}

function calleeName(n: Node | null | undefined, imported: Map<string, string>): string | null {
  if (!n) return null;
  if (n.type === "identifier") return imported.get(n.text) ?? n.text;
  if (n.type === "member_expression") {
    const obj = n.childForFieldName("object");
    const prop = n.childForFieldName("property");
    if (obj?.type === "identifier" && prop)
      return `${imported.get(obj.text) ?? obj.text}.${prop.text}`;
  }
  return null;
}

function topLevel(node: Node): boolean {
  for (let p: Node | null = node.parent; p; p = p.parent)
    if (FUNCTION_SCOPES.has(p.type)) return false;
  return true;
}

/** Local names bound to a recognized top-level drizzle() constructor call. */
export function drizzleClients(root: Node, facts: FileFacts): string[] {
  if (!["typescript", "tsx", "javascript"].includes(facts.lang)) return [];
  const imported = importedFrom(facts);
  const clients: string[] = [];
  for (const decl of root.descendantsOfType("variable_declarator")) {
    const name = decl.childForFieldName("name");
    const value = decl.childForFieldName("value");
    if (name?.type !== "identifier" || value?.type !== "call_expression") continue;
    if (!topLevel(decl)) continue;
    const callee = value.childForFieldName("function");
    const fn = calleeName(callee, imported);
    if (!fn || !(fn === "drizzle-orm.drizzle" || /^drizzle-orm\/.+\.drizzle$/.test(fn))) continue;
    if (callee?.type === "identifier" && isShadowedAtCall(value, callee.text)) continue;
    if (callee?.type === "member_expression") {
      const obj = callee.childForFieldName("object");
      if (obj?.type === "identifier" && isShadowedAtCall(value, obj.text)) continue;
    }
    clients.push(name.text);
  }
  return clients;
}

const FUNCTION_SCOPES = new Set([
  "arrow_function",
  "function_expression",
  "function_declaration",
  "generator_function_declaration",
  "method_definition",
]);

function ownerAt(facts: FileFacts, line: number): string {
  let best: { id: string; size: number } | null = null;
  for (const s of facts.symbols) {
    if (s.startLine <= line && line <= s.endLine) {
      const size = s.endLine - s.startLine;
      if (!best || size < best.size) best = { id: s.id, size };
    }
  }
  return best?.id ?? `${facts.path}#<module>`;
}

function declaresName(node: Node, name: string): boolean {
  for (const decl of node.descendantsOfType("variable_declarator")) {
    const n = decl.childForFieldName("name");
    if (n?.type === "identifier" && n.text === name) return true;
    if (
      n &&
      n.type !== "identifier" &&
      n.descendantsOfType("identifier").some((id) => id.text === name)
    )
      return true;
  }
  for (const fn of node.descendantsOfType(["function_declaration", "class_declaration", "class"])) {
    const n = fn.childForFieldName("name");
    if (n?.text === name) return true;
  }
  for (const c of node.descendantsOfType("catch_clause")) {
    const p = c.childForFieldName("parameter");
    if (p?.descendantsOfType("identifier").some((id) => id.text === name)) return true;
  }
  return false;
}

function isShadowedAtCall(node: Node, name: string): boolean {
  let inFunction = false;
  for (let scope: Node | null = node.parent; scope; scope = scope.parent) {
    if (FUNCTION_SCOPES.has(scope.type)) {
      inFunction = true;
      const params = scope.childForFieldName("parameters");
      if (params?.descendantsOfType("identifier").some((id) => id.text === name)) return true;
      const body = scope.childForFieldName("body");
      if (body && declaresName(body, name)) return true;
      continue;
    }
    if (!inFunction && scope.type === "statement_block") {
      if (declaresName(scope, name)) return true;
    }
  }
  return false;
}

function clientProvenance(
  name: string,
  clients: Set<string>,
  imports: Set<string>,
): { client: string; clientLocal: boolean } | null {
  if (clients.has(name)) return { client: name, clientLocal: true };
  if (imports.has(name)) return { client: name, clientLocal: false };
  return null;
}

/** Direct Drizzle query builder calls on a recognized db client. */
export function drizzleQueries(root: Node, facts: FileFacts): QueryFact[] {
  if (!["typescript", "tsx", "javascript"].includes(facts.lang)) return [];
  const importedLocals = new Set<string>();
  for (const imp of facts.imports) for (const b of imp.bindings) importedLocals.add(b.local);
  const localTables = new Set<string>();
  for (const t of facts.tables) if (t.source === "Drizzle" && t.model) localTables.add(t.model);
  const tableCandidates = new Set<string>(localTables);
  for (const imp of facts.imports) for (const b of imp.bindings) tableCandidates.add(b.local);
  const clients = new Set(drizzleClients(root, facts));

  const out: QueryFact[] = [];
  const seen = new Set<string>();

  function push(
    model: string,
    access: "read" | "write",
    line: number,
    prov: { client: string; clientLocal: boolean },
  ) {
    const owner = ownerAt(facts, line);
    const key = `${owner}|${model}|${access}|${line}|${prov.client}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ owner, name: model, access, line, tableModel: model, ...prov });
  }

  for (const n of root.descendantsOfType("call_expression")) {
    const fn = n.childForFieldName("function");
    const args = n.childForFieldName("arguments");
    if (fn?.type !== "member_expression") continue;
    const method = fn.childForFieldName("property")?.text;
    const obj = fn.childForFieldName("object");
    if (!method || !obj) continue;

    // db.insert(table), db.update(table), db.delete(table)
    if (method === "insert" || method === "update" || method === "delete") {
      if (obj.type !== "identifier") continue;
      const prov = clientProvenance(obj.text, clients, importedLocals);
      if (!prov) continue;
      const tableArg = args?.namedChild(0);
      const table = tableArg?.type === "identifier" ? tableArg.text : null;
      if (!table || !tableCandidates.has(table)) continue;
      if (clients.has(table)) continue;
      if (isShadowedAtCall(n, prov.client) || isShadowedAtCall(n, table)) continue;
      push(table, "write", n.startPosition.row + 1, prov);
      continue;
    }

    // db.select(...).from(table)
    if (method === "from") {
      const tableArg = args?.namedChild(0);
      const table = tableArg?.type === "identifier" ? tableArg.text : null;
      if (!table || !tableCandidates.has(table)) continue;
      if (clients.has(table)) continue;
      const selectCall = obj;
      if (selectCall.type !== "call_expression") continue;
      const selectFn = selectCall.childForFieldName("function");
      if (selectFn?.type !== "member_expression") continue;
      if (selectFn.childForFieldName("property")?.text !== "select") continue;
      const dbObj = selectFn.childForFieldName("object");
      if (dbObj?.type !== "identifier") continue;
      const prov = clientProvenance(dbObj.text, clients, importedLocals);
      if (!prov) continue;
      if (isShadowedAtCall(n, prov.client) || isShadowedAtCall(n, table)) continue;
      push(table, "read", n.startPosition.row + 1, prov);
    }
  }

  return out;
}
