import type { CodeTable } from "../../../../shared/model.ts";

/** Only draw an ER edge when its target declaration and column are unambiguous. */
export function schemaRelations(tables: CodeTable[]) {
  return tables.flatMap((table) =>
    table.columns.flatMap((column) => {
      const ref = column.references;
      if (!ref) return [];
      const matches = tables.filter((t) => t.name === ref.table);
      const local = matches.filter((t) => t.file === table.file);
      const candidates = local.length ? local : matches;
      const target =
        candidates.length === 1 &&
        ref.column &&
        candidates[0].columns.some((c) => c.name === ref.column)
          ? candidates[0]
          : null;
      return [{ table, column, target, reference: ref }];
    }),
  );
}
