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

/** Local names bound to a recognized drizzle() constructor call. */
export function drizzleClients(root: Node, facts: FileFacts): string[] {
  if (!["typescript", "tsx", "javascript"].includes(facts.lang)) return [];
  const imported = importedFrom(facts);
  const clients: string[] = [];
  for (const decl of root.descendantsOfType("variable_declarator")) {
    const name = decl.childForFieldName("name");
    const value = decl.childForFieldName("value");
    if (name?.type !== "identifier" || value?.type !== "call_expression") continue;
    const fn = calleeName(value.childForFieldName("function"), imported);
    if (fn && (fn === "drizzle-orm.drizzle" || /^drizzle-orm\/.+\.drizzle$/.test(fn)))
      clients.push(name.text);
  }
  // Also recognize direct drizzle(...) import: import { drizzle } from "drizzle-orm/node-postgres"; const db = drizzle(...)
  // Handled above via imported map.
  return clients;
}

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

function isKnownDrizzleClient(name: string, clients: Set<string>, imports: Set<string>): boolean {
  if (clients.has(name)) return true;
  // Import provenance: an imported binding can be a db client from another module.
  // Exclude if it is also a known local drizzle table binding in this scope? No, tables are in drizzleTables.
  return imports.has(name);
}

/** Direct Drizzle query builder calls on a recognized db client. */
export function drizzleQueries(root: Node, facts: FileFacts): QueryFact[] {
  if (!["typescript", "tsx", "javascript"].includes(facts.lang)) return [];
  const importedLocals = new Set<string>();
  for (const imp of facts.imports) for (const b of imp.bindings) importedLocals.add(b.local);
  const localTables = new Set<string>();
  for (const t of facts.tables) if (t.source === "Drizzle" && t.model) localTables.add(t.model);
  // Table bindings may also be imported. Keep them as candidates; resolve validates.
  const tableCandidates = new Set<string>(localTables);
  for (const imp of facts.imports) {
    for (const b of imp.bindings) {
      // Any imported name could be a drizzle table binding; resolution confirms.
      tableCandidates.add(b.local);
    }
  }
  const clients = new Set(drizzleClients(root, facts));

  const out: QueryFact[] = [];
  const seen = new Set<string>();

  function push(model: string, access: "read" | "write", line: number) {
    const owner = ownerAt(facts, line);
    const key = `${owner}|${model}|${access}|${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ owner, name: model, access, line, tableModel: model });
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
      if (!isKnownDrizzleClient(obj.text, clients, importedLocals)) continue;
      const tableArg = args?.namedChild(0);
      const table = tableArg?.type === "identifier" ? tableArg.text : null;
      if (!table || !tableCandidates.has(table)) continue;
      // Exclude if table is a known drizzle client - "unrelated db-like objects or table variables..."
      if (clients.has(table)) continue;
      push(table, "write", n.startPosition.row + 1);
      continue;
    }

    // db.select(...).from(table)
    if (method === "from") {
      const tableArg = args?.namedChild(0);
      const table = tableArg?.type === "identifier" ? tableArg.text : null;
      if (!table || !tableCandidates.has(table)) continue;
      if (clients.has(table)) continue;
      // find root object of select chain: db.select(...).from(table)
      const selectCall = obj;
      if (selectCall.type !== "call_expression") continue;
      const selectFn = selectCall.childForFieldName("function");
      if (selectFn?.type !== "member_expression") continue;
      if (selectFn.childForFieldName("property")?.text !== "select") continue;
      const dbObj = selectFn.childForFieldName("object");
      if (dbObj?.type !== "identifier") continue;
      if (!isKnownDrizzleClient(dbObj.text, clients, importedLocals)) continue;
      push(table, "read", n.startPosition.row + 1);
    }
  }

  return out;
}
