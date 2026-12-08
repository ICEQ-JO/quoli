import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import ts from "typescript-compiler";
import type { CodeEdge } from "../../shared/model.ts";
import type { FileFacts } from "./extract.ts";

/** A virtual compiler host sees only files already admitted by the graph's local scan. */
export function typescriptCalls(
  root: string,
  facts: FileFacts[],
  read: (path: string) => string | null,
  configs: string[],
): CodeEdge[] {
  const sources = new Map<string, string>();
  for (const f of facts) {
    if (!["typescript", "tsx", "javascript"].includes(f.lang)) continue;
    const text = read(f.path);
    if (text !== null) sources.set(resolve(root, f.path), text);
  }
  const configText = new Map(configs.map((p) => [resolve(root, p), read(p) ?? ""]));
  const edges = new Map<string, CodeEdge>();
  const groups = new Map<string, FileFacts[]>();
  for (const f of facts.filter((f) => f.lang === "typescript" || f.lang === "tsx")) {
    const abs = resolve(root, f.path);
    const config =
      [...configText.keys()]
        .filter((p) => {
          if (basename(p) !== "tsconfig.json") return false;
          const dir = dirname(p);
          const rel = relative(dir, abs);
          if (rel === ".." || rel.startsWith(`..${sep}`)) return false;
          return !isAbsolute(rel);
        })
        .sort((a, b) => b.length - a.length)[0] ?? "";
    groups.set(config, [...(groups.get(config) ?? []), f]);
  }
  for (const [config, files] of groups) {
    const options: ts.CompilerOptions = {
      noLib: true,
      noEmit: true,
      allowJs: true,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      jsx: ts.JsxEmit.Preserve,
    };
    if (config) {
      const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, {
        useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
        getCurrentDirectory: () => root,
        fileExists: (p: string) => configText.has(resolve(p)) || sources.has(resolve(p)),
        readFile: (p: string) => configText.get(resolve(p)) ?? sources.get(resolve(p)),
        readDirectory: () => [...sources.keys()],
        onUnRecoverableConfigFileDiagnostic: () => {},
      } as unknown as ts.ParseConfigFileHost);
      Object.assign(options, parsed?.options, { noLib: true, noEmit: true });
    }
    const host = ts.createCompilerHost(options);
    host.getCurrentDirectory = () => root;
    host.fileExists = (p) => sources.has(resolve(p));
    host.readFile = (p) => sources.get(resolve(p));
    host.directoryExists = (p) => {
      const rp = resolve(p);
      return [...sources.keys()].some((s) => {
        const rel = relative(rp, s);
        if (rel === ".." || rel.startsWith(`..${sep}`)) return false;
        return !isAbsolute(rel);
      });
    };
    host.getDirectories = () => [];
    host.getSourceFile = (p, version) => {
      const text = sources.get(resolve(p));
      return text === undefined ? undefined : ts.createSourceFile(p, text, version, true);
    };
    host.writeFile = () => {};
    const program = ts.createProgram(
      files.map((f) => resolve(root, f.path)),
      options,
      host,
    );
    const checker = program.getTypeChecker();
    const byPath = new Map(facts.map((f) => [resolve(root, f.path), f]));
    const targetOf = (declaration: ts.Declaration): string | undefined => {
      if (
        !(
          ts.isFunctionDeclaration(declaration) ||
          ts.isMethodDeclaration(declaration) ||
          ts.isConstructorDeclaration(declaration) ||
          ts.isArrowFunction(declaration) ||
          ts.isFunctionExpression(declaration) ||
          ts.isClassDeclaration(declaration)
        )
      )
        return undefined;
      const names: string[] = [];
      for (let n: ts.Node | undefined = declaration; n && !ts.isSourceFile(n); n = n.parent) {
        if (ts.isConstructorDeclaration(n)) continue;
        if (
          ts.isFunctionDeclaration(n) ||
          ts.isMethodDeclaration(n) ||
          ts.isClassDeclaration(n) ||
          ts.isVariableDeclaration(n) ||
          ts.isPropertyDeclaration(n)
        ) {
          const name = n.name;
          if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name))) names.unshift(name.text);
        }
      }
      const f = byPath.get(resolve(declaration.getSourceFile().fileName));
      return f?.symbols.find((s) => s.qualifiedName === names.join("."))?.id;
    };
    for (const f of files) {
      const source = program.getSourceFile(resolve(root, f.path));
      if (!source) continue;
      const calls = new Map(
        f.calls.filter((c) => c.kind === "call" || c.kind === "new").map((c) => [c.offset, c]),
      );
      const visit = (n: ts.Node) => {
        if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
          const call = calls.get(n.getStart(source));
          let declaration: ts.Declaration | undefined =
            checker.getResolvedSignature(n)?.declaration;
          if (!declaration && ts.isNewExpression(n)) {
            let symbol = checker.getSymbolAtLocation(n.expression);
            if (symbol && symbol.flags & ts.SymbolFlags.Alias)
              symbol = checker.getAliasedSymbol(symbol);
            declaration = symbol?.declarations?.find(ts.isClassDeclaration);
          }
          const to = declaration ? targetOf(declaration) : undefined;
          if (call && to) {
            const key = `${call.owner}|${to}`;
            edges.set(key, {
              from: call.owner,
              to,
              kind: "call",
              certainty: "resolved",
              file: f.path,
              line: call.line,
            });
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(source);
    }
  }
  return [...edges.values()];
}
