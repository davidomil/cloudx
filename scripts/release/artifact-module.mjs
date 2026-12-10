import ts from "typescript";

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_REFERENCES = 65536;
const MAX_SPECIFIER_LENGTH = 4096;

export class ArtifactModule {
  #source;
  #imports;
  #unresolvedImports;
  #resources;
  #unresolvedResources;
  #literalSpans;

  constructor({ file, source }) {
    if (typeof file !== "string" || !file.length || file.includes("\0"))
      throw new TypeError("An artifact module file name is required.");
    if (typeof source !== "string")
      throw new TypeError("Artifact module source must be a string.");
    if (Buffer.byteLength(source, "utf8") > MAX_SOURCE_BYTES)
      throw new RangeError("Artifact module source exceeds its 4 MiB limit.");
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext);
    assertSyntax(tree);
    const imports = [];
    const unresolvedImports = [];
    const resources = [];
    const unresolvedResources = [];
    const moduleResources = new WeakSet();
    let referenceCount = 0;
    const pending = [tree];
    while (pending.length) {
      const node = pending.pop();
      let kind;
      let argument;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier) {
          kind = "import-statement";
          argument = node.moduleSpecifier;
        }
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference)
      ) {
        kind = "require-call";
        argument = node.moduleReference.expression;
      } else if (ts.isCallExpression(node)) {
        kind = callKind(node.expression);
        argument = node.arguments[0];
        if (kind === "dynamic-import") {
          const resource = moduleResource(argument);
          if (resource) {
            moduleResources.add(resource);
            if (ts.isStringLiteralLike(resource.arguments[0])) kind = undefined;
          }
        }
      } else if (isImportMetaResource(node)) {
        kind = "import-meta-url";
        argument = node.arguments[0];
      }
      if (kind) {
        if (++referenceCount > MAX_REFERENCES)
          throw new RangeError(
            "Artifact module reference count exceeds its 65536 limit.",
          );
        const expression = argument ?? node;
        const start = expression.getStart(tree);
        const end = expression.getEnd();
        if (argument && ts.isStringLiteralLike(argument)) {
          assertSpecifier(argument.text);
          const edge = { kind, specifier: argument.text, start, end };
          if (kind === "import-meta-url")
            resources.push(
              Object.freeze({
                ...edge,
                loadsModule: moduleResources.has(node),
              }),
            );
          else imports.push(Object.freeze(edge));
        } else {
          const edge = { expression: source.slice(start, end), start, end };
          if (kind === "import-meta-url")
            unresolvedResources.push(Object.freeze(edge));
          else unresolvedImports.push(Object.freeze({ kind, ...edge }));
        }
      }
      ts.forEachChild(node, (child) => {
        pending.push(child);
      });
    }
    this.#source = source;
    this.#imports = Object.freeze(
      imports.sort((left, right) => left.start - right.start),
    );
    this.#unresolvedImports = Object.freeze(
      unresolvedImports.sort((left, right) => left.start - right.start),
    );
    this.#resources = Object.freeze(
      resources.sort((left, right) => left.start - right.start),
    );
    this.#unresolvedResources = Object.freeze(
      unresolvedResources.sort((left, right) => left.start - right.start),
    );
    this.#literalSpans = new Map(
      [...this.#imports, ...this.#resources].map((edge) => [edge.start, edge]),
    );
    Object.freeze(this);
  }

  get imports() {
    return this.#imports;
  }

  get unresolvedImports() {
    return this.#unresolvedImports;
  }

  get resources() {
    return this.#resources;
  }

  get unresolvedResources() {
    return this.#unresolvedResources;
  }

  rewrite(replacements) {
    if (!(replacements instanceof Map))
      throw new TypeError("Artifact module replacements must be a Map.");
    const changes = [];
    for (const [position, specifier] of replacements) {
      if (!Number.isInteger(position) || !this.#literalSpans.has(position))
        throw new RangeError(
          "A replacement position must match an original import or resource literal span.",
        );
      assertSpecifier(specifier);
      const edge = this.#literalSpans.get(position);
      if (specifier !== edge.specifier) changes.push({ edge, specifier });
    }
    changes.sort((left, right) => left.edge.start - right.edge.start);
    const parts = [];
    let offset = 0;
    for (const { edge, specifier } of changes) {
      parts.push(
        this.#source.slice(offset, edge.start),
        JSON.stringify(specifier),
      );
      offset = edge.end;
    }
    parts.push(this.#source.slice(offset));
    return parts.join("");
  }
}

function assertSpecifier(specifier) {
  if (
    typeof specifier !== "string" ||
    !specifier.length ||
    specifier.length > MAX_SPECIFIER_LENGTH ||
    !specifier.isWellFormed() ||
    /[\u0000-\u001f\u007f]/u.test(specifier)
  )
    throw new TypeError(
      "A module specifier must contain 1 to 4096 well-formed characters without control characters.",
    );
}

function unparenthesized(expression) {
  while (ts.isParenthesizedExpression(expression))
    expression = expression.expression;
  return expression;
}

function isImportMetaResource(expression) {
  if (!ts.isNewExpression(expression) || expression.arguments?.length !== 2)
    return false;
  const constructor = unparenthesized(expression.expression);
  const base = unparenthesized(expression.arguments[1]);
  if (
    !ts.isIdentifier(constructor) ||
    constructor.text !== "URL" ||
    !ts.isPropertyAccessExpression(base) ||
    base.questionDotToken ||
    base.name.text !== "url"
  )
    return false;
  return (
    ts.isMetaProperty(base.expression) &&
    base.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    base.expression.name.text === "meta"
  );
}

function moduleResource(argument) {
  if (!argument) return undefined;
  let expression = unparenthesized(argument);
  if (
    ts.isPropertyAccessExpression(expression) &&
    !expression.questionDotToken &&
    expression.name.text === "href"
  )
    expression = unparenthesized(expression.expression);
  return isImportMetaResource(expression) ? expression : undefined;
}

function callKind(expression) {
  const callee = unparenthesized(expression);
  if (callee.kind === ts.SyntaxKind.ImportKeyword) return "dynamic-import";
  if (ts.isIdentifier(callee) && callee.text === "require")
    return "require-call";
  if (
    !ts.isPropertyAccessExpression(callee) &&
    !ts.isElementAccessExpression(callee)
  )
    return undefined;
  const receiver = unparenthesized(callee.expression);
  if (!ts.isIdentifier(receiver) || receiver.text !== "require")
    return undefined;
  const property = ts.isPropertyAccessExpression(callee)
    ? callee.name.text
    : callee.argumentExpression &&
        ts.isStringLiteralLike(callee.argumentExpression)
      ? callee.argumentExpression.text
      : undefined;
  if (property === "resolve") return "require-resolve";
  return undefined;
}

function assertSyntax(tree) {
  const program = ts.createProgram(
    [],
    {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.Preserve,
      allowJs: true,
      noEmit: true,
      noResolve: true,
      noLib: true,
      types: [],
    },
    {
      getSourceFile: () => undefined,
      getDefaultLibFileName: () => "",
      writeFile: () => {
        throw new Error("Artifact module syntax checking must not emit files.");
      },
      getCurrentDirectory: () => "",
      getCanonicalFileName: (file) => file,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
      fileExists: () => false,
      readFile: () => undefined,
    },
  );
  const diagnostic = program.getSyntacticDiagnostics(tree)[0];
  if (!diagnostic) return;
  const { line, character } = tree.getLineAndCharacterOfPosition(
    diagnostic.start ?? 0,
  );
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
  throw new SyntaxError(
    `${tree.fileName}:${line + 1}:${character + 1} TS${diagnostic.code}: ${message}`,
  );
}
