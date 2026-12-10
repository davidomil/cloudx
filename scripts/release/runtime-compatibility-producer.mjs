import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import ts from "typescript";
import { build } from "esbuild";
import {
  assert,
  canonicalJson,
  relativePath,
  runtimeCompatibilityPath,
} from "./manifest.mjs";

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 256;

function nodes(root) {
  const result = [],
    pending = [root];
  while (pending.length) {
    const node = pending.pop();
    result.push(node);
    ts.forEachChild(node, (child) => {
      pending.push(child);
    });
  }
  return result;
}

function scopeNodes(root) {
  const result = [],
    pending = [root];
  while (pending.length) {
    const node = pending.pop();
    if (ts.isFunctionLike(node)) continue;
    result.push(node);
    ts.forEachChild(node, (child) => {
      pending.push(child);
    });
  }
  return result;
}

function unwrapped(node) {
  while (
    node &&
    (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node))
  )
    node = node.expression;
  return node;
}

function returned(body, message) {
  return unwrapped(
    one(body.statements.filter(ts.isReturnStatement), message).expression,
  );
}

function exported(node) {
  return node.modifiers?.some(
    (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
  );
}

function one(values, message) {
  assert(values.length === 1, message);
  return values[0];
}

function fileIdentity(info) {
  return [
    info.dev,
    info.ino,
    info.mode,
    info.nlink,
    info.size,
    info.mtimeNs,
    info.ctimeNs,
  ].join(":");
}

async function snapshot(file, limit = MAX_FILE_BYTES) {
  assert(
    (await fs.realpath(file)) === file,
    "Producer inputs must be canonical files without links.",
  );
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await handle.stat({ bigint: true });
    assert(
      before.isFile() &&
        before.nlink === 1n &&
        !(before.mode & 0o7000n) &&
        before.size <= BigInt(limit),
      "Producer inputs must be bounded singly-linked regular files.",
    );
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        length,
        bytes.length - length,
        null,
      );
      if (!bytesRead) break;
      length += bytesRead;
    }
    assert(
      length === Number(before.size) &&
        fileIdentity(before) ===
          fileIdentity(await handle.stat({ bigint: true })) &&
        fileIdentity(before) ===
          fileIdentity(await fs.lstat(file, { bigint: true })) &&
        (await fs.realpath(file)) === file,
      "Producer input changed while capturing its implementation.",
    );
    const content = bytes.subarray(0, length);
    return {
      source: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        content,
      ),
      digest: `sha256:${createHash("sha256").update(content).digest("hex")}`,
      size: length,
      identity: fileIdentity(before),
    };
  } finally {
    await handle.close();
  }
}

class EmittedModule {
  constructor(file, source) {
    this.tree = ts.createSourceFile(
      file,
      source,
      ts.ScriptTarget.ESNext,
      true,
      ts.ScriptKind.JS,
    );
    const program = ts.createProgram(
      [file],
      {
        allowJs: true,
        noResolve: true,
        noLib: true,
        noEmit: true,
        types: [],
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
      },
      {
        getSourceFile: (name) => (name === file ? this.tree : undefined),
        getDefaultLibFileName: () => "",
        writeFile: () => {
          throw new Error("Runtime producer parsing must not emit files.");
        },
        getCurrentDirectory: () => path.dirname(file),
        getCanonicalFileName: (name) => name,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => "\n",
        fileExists: (name) => name === file,
        readFile: (name) => (name === file ? source : undefined),
      },
    );
    assert(
      program.getSyntacticDiagnostics(this.tree).length === 0,
      "Runtime producer implementation has invalid syntax.",
    );
    this.checker = program.getTypeChecker();
  }

  function(name, requireExport = true) {
    return one(
      this.tree.statements.filter(
        (statement) =>
          ts.isFunctionDeclaration(statement) &&
          statement.name?.text === name &&
          statement.body &&
          (!requireExport || exported(statement)),
      ),
      `Runtime producer requires one ${name} function binding.`,
    );
  }

  importFor(symbol) {
    const declaration = one(
      symbol?.declarations ?? [],
      "Runtime producer requires one imported binding.",
    );
    assert(
      ts.isImportSpecifier(declaration),
      "Runtime producer requires a named imported binding.",
    );
    const statement = declaration.parent.parent.parent;
    assert(
      ts.isImportDeclaration(statement) &&
        ts.isStringLiteral(statement.moduleSpecifier),
      "Runtime producer requires an explicit module import.",
    );
    return {
      specifier: statement.moduleSpecifier.text,
      name: declaration.propertyName?.text ?? declaration.name.text,
    };
  }

  importedCall(root, name, constructor = false) {
    return one(
      scopeNodes(root).filter(
        (node) =>
          (constructor
            ? ts.isNewExpression(node)
            : ts.isCallExpression(node)) &&
          ts.isIdentifier(node.expression) &&
          (
            this.checker.getSymbolAtLocation(node.expression)?.declarations ??
            []
          ).some(
            (declaration) =>
              ts.isImportSpecifier(declaration) &&
              (declaration.propertyName?.text ?? declaration.name.text) ===
                name,
          ),
      ),
      `Runtime producer requires one actual ${name} call binding.`,
    );
  }

  sameBinding(left, right) {
    return Boolean(
      left &&
      right &&
      ts.isIdentifier(left) &&
      ts.isIdentifier(right) &&
      this.checker.getSymbolAtLocation(left) ===
        this.checker.getSymbolAtLocation(right),
    );
  }

  capturedResult(invocation, body) {
    let initializer = invocation;
    if (ts.isAwaitExpression(initializer.parent))
      initializer = initializer.parent;
    const capture = initializer.parent;
    assert(
      ts.isVariableDeclaration(capture) &&
        ts.isIdentifier(capture.name) &&
        capture.initializer === initializer,
      "Runtime producer requires a directly captured immutable result binding.",
    );
    this.assertImmutableResult(capture.name, body);
    return capture.name;
  }

  assertImmutableResult(identifier, body) {
    const binding =
      this.checker.getSymbolAtLocation(identifier)?.valueDeclaration;
    assert(
      binding &&
        ts.isVariableDeclaration(binding) &&
        binding.initializer &&
        ts.isVariableDeclarationList(binding.parent) &&
        binding.parent.flags & ts.NodeFlags.Const &&
        ts.isVariableStatement(binding.parent.parent) &&
        binding.parent.parent.parent === body,
      "Runtime producer requires its direct immutable result binding.",
    );
  }

  advertisedIdentity(body, invocation, role) {
    const result = returned(
      body,
      "Runtime producer requires one direct role result.",
    );
    if (role === "web" && result === invocation) return;
    const capture = this.capturedResult(invocation, body);
    assert(
      ts.isObjectLiteralExpression(result),
      "Runtime producer requires its actual role identity result.",
    );
    assert(
      result.properties.every(
        (property) =>
          (ts.isPropertyAssignment(property) ||
            ts.isMethodDeclaration(property)) &&
          ts.isIdentifier(property.name) &&
          ["identity", "admit"].includes(property.name.text),
      ) &&
        new Set(result.properties.map((property) => property.name.text))
          .size === result.properties.length,
      "Runtime producer identity result cannot contain overriding properties or spreads.",
    );
    const identity = one(
      result.properties.filter(
        (property) =>
          ts.isPropertyAssignment(property) &&
          ts.isIdentifier(property.name) &&
          property.name.text === "identity",
      ),
      "Runtime producer requires one advertised identity callback.",
    ).initializer;
    assert(
      ts.isArrowFunction(identity) && !ts.isBlock(identity.body),
      "Runtime producer requires its direct advertised identity callback.",
    );
    const advertised = unwrapped(identity.body);
    const member =
      role === "web"
        ? advertised
        : ts.isCallExpression(advertised) && advertised.arguments.length === 0
          ? advertised.expression
          : undefined;
    assert(
      member &&
        ts.isPropertyAccessExpression(member) &&
        member.name.text ===
          (role === "web" ? "releaseIdentity" : "identity") &&
        this.sameBinding(member.expression, capture),
      "Runtime producer advertised identity is disconnected from its original runtime result.",
    );
  }

  reachesCall(body, target, receiver) {
    const pending = [body],
      visited = new Set();
    while (pending.length) {
      const scope = pending.pop();
      if (visited.has(scope)) continue;
      visited.add(scope);
      for (const node of scopeNodes(scope)) {
        if (!ts.isCallExpression(node)) continue;
        if (ts.isIdentifier(node.expression)) {
          const symbol = this.checker.getSymbolAtLocation(node.expression);
          if (symbol === target) return true;
          const binding = symbol?.valueDeclaration;
          const callable =
            binding && ts.isVariableDeclaration(binding)
              ? binding.initializer
              : binding;
          if (callable && ts.isFunctionLike(callable) && callable.body)
            pending.push(callable.body);
        }
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          this.sameBinding(node.expression.expression, receiver) &&
          ["get", "addHook"].includes(node.expression.name.text)
        )
          for (const argument of node.arguments)
            if (
              (ts.isArrowFunction(argument) ||
                ts.isFunctionExpression(argument)) &&
              argument.body
            )
              pending.push(argument.body);
      }
    }
    return false;
  }

  localSymbol(name) {
    const declarations = [];
    for (const statement of this.tree.statements) {
      if (
        ts.isImportDeclaration(statement) &&
        statement.importClause?.namedBindings &&
        ts.isNamedImports(statement.importClause.namedBindings)
      )
        declarations.push(
          ...statement.importClause.namedBindings.elements.filter(
            (element) => element.name.text === name,
          ),
        );
      if (ts.isVariableStatement(statement))
        declarations.push(
          ...statement.declarationList.declarations.filter(
            (declaration) =>
              ts.isIdentifier(declaration.name) &&
              declaration.name.text === name,
          ),
        );
    }
    return this.checker.getSymbolAtLocation(
      one(
        declarations,
        "Runtime producer requires one unambiguous local binding.",
      ).name,
    );
  }
}

class ImplementationCapture {
  #directory;
  #records = new Map();
  #modules = new Map();
  #resolved = new Map();
  #totalBytes = 0;

  constructor(directory) {
    this.#directory = directory;
  }

  async read(relative) {
    assert(
      relativePath(relative),
      "Runtime producer implementation paths must be exact relative files.",
    );
    if (this.#records.has(relative)) return this.#records.get(relative);
    assert(
      this.#records.size < MAX_FILES,
      "Runtime producer implementation exceeds its file bound.",
    );
    const record = await snapshot(path.join(this.#directory, relative));
    this.#totalBytes += record.size;
    assert(
      this.#totalBytes <= MAX_TOTAL_BYTES,
      "Runtime producer implementation exceeds its byte bound.",
    );
    this.#records.set(relative, record);
    return record;
  }

  async module(relative) {
    if (this.#modules.has(relative)) return this.#modules.get(relative);
    const record = await this.read(relative);
    assert(
      [".js", ".mjs"].includes(path.extname(relative)),
      "Runtime producer bindings require emitted ESM JavaScript.",
    );
    if (path.extname(relative) === ".js") {
      let current = path.posix.dirname(relative);
      for (;;) {
        const metadata =
          current === "." ? "package.json" : `${current}/package.json`;
        try {
          const scope = JSON.parse((await this.read(metadata)).source);
          assert(
            scope.type === "module",
            "Runtime producer JavaScript requires its exact ESM package scope.",
          );
          break;
        } catch (error) {
          if (error.code !== "ENOENT" || current === ".") throw error;
          current = path.posix.dirname(current);
        }
      }
    }
    const module = new EmittedModule(
      path.join(this.#directory, relative),
      record.source,
    );
    this.#modules.set(relative, module);
    return module;
  }

  async resolve(importer, specifier) {
    const key = `${importer}\0${specifier}`;
    if (this.#resolved.has(key)) return this.#resolved.get(key);
    assert(
      typeof specifier === "string" &&
        specifier.length > 0 &&
        !/[?#\\]/.test(specifier) &&
        !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(specifier),
      "Runtime producer bindings require original file imports.",
    );
    let resolved;
    await build({
      absWorkingDir: this.#directory,
      stdin: {
        contents: "",
        resolveDir: this.#directory,
        sourcefile: "runtime-compatibility-analysis.mjs",
      },
      write: false,
      bundle: true,
      platform: "node",
      format: "esm",
      mainFields: ["main"],
      conditions: ["node", "node-addons", "module-sync"],
      tsconfigRaw: {},
      logLevel: "silent",
      plugins: [
        {
          name: "runtime-producer-binding",
          setup: (builder) => {
            builder.onStart(async () => {
              resolved = await builder.resolve(specifier, {
                importer: path.join(this.#directory, importer),
                resolveDir: path.dirname(path.join(this.#directory, importer)),
                namespace: "file",
                kind: "import-statement",
              });
            });
          },
        },
      ],
    });
    assert(
      resolved &&
        resolved.errors.length === 0 &&
        resolved.path &&
        resolved.namespace === "file" &&
        !resolved.external &&
        !resolved.suffix,
      "Runtime producer import binding cannot resolve its exact implementation.",
    );
    const relative = path
      .relative(this.#directory, resolved.path)
      .split(path.sep)
      .join("/");
    assert(
      relativePath(relative) &&
        (await fs.realpath(resolved.path)) === resolved.path,
      "Runtime producer binding escapes its canonical component.",
    );
    if (specifier.startsWith("."))
      assert(
        path.resolve(
          path.dirname(path.join(this.#directory, importer)),
          specifier,
        ) === resolved.path,
        "Runtime producer ESM bindings require an exact file, not extension or index guessing.",
      );
    if (!specifier.startsWith(".")) {
      let current = path.posix.dirname(relative);
      for (;;) {
        const metadata =
          current === "." ? "package.json" : `${current}/package.json`;
        try {
          await this.read(metadata);
          break;
        } catch (error) {
          if (error.code !== "ENOENT" || current === ".") throw error;
          current = path.posix.dirname(current);
        }
      }
    }
    this.#resolved.set(key, relative);
    return relative;
  }

  async importedTarget(file, module, identifier) {
    const binding = module.importFor(
      module.checker.getSymbolAtLocation(identifier),
    );
    return {
      file: await this.resolve(file, binding.specifier),
      name: binding.name,
    };
  }

  async constant(file, name, visiting = new Set()) {
    const key = `${file}:${name}`;
    assert(
      !visiting.has(key),
      "Runtime producer binding contains an unresolved export cycle.",
    );
    const next = new Set([...visiting, key]);
    const module = await this.module(file);
    const explicit = [];
    const stars = [];
    for (const statement of module.tree.statements) {
      if (ts.isVariableStatement(statement) && exported(statement))
        for (const declaration of statement.declarationList.declarations)
          if (
            ts.isIdentifier(declaration.name) &&
            declaration.name.text === name
          )
            explicit.push({
              symbol: module.checker.getSymbolAtLocation(declaration.name),
            });
      if (!ts.isExportDeclaration(statement)) continue;
      if (!statement.exportClause && statement.moduleSpecifier)
        stars.push(statement.moduleSpecifier.text);
      else if (
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause)
      )
        for (const element of statement.exportClause.elements)
          if (element.name.text === name)
            explicit.push(
              statement.moduleSpecifier
                ? {
                    specifier: statement.moduleSpecifier.text,
                    name: element.propertyName?.text ?? element.name.text,
                  }
                : {
                    symbol: module.localSymbol(
                      element.propertyName?.text ?? element.name.text,
                    ),
                  },
            );
    }
    assert(
      explicit.length <= 1,
      "Runtime producer has an ambiguous duplicate exported binding.",
    );
    if (explicit.length) {
      const binding = explicit[0];
      return binding.specifier
        ? this.constant(
            await this.resolve(file, binding.specifier),
            binding.name,
            next,
          )
        : this.localConstant(file, module, binding.symbol, next);
    }
    const candidates = [];
    for (const specifier of stars) {
      const value = await this.constant(
        await this.resolve(file, specifier),
        name,
        next,
      );
      if (value && !candidates.some((candidate) => candidate.key === value.key))
        candidates.push(value);
    }
    assert(
      candidates.length <= 1,
      "Runtime producer has ambiguous wildcard export bindings.",
    );
    return candidates[0];
  }

  async localConstant(file, module, symbol, visiting = new Set()) {
    const declaration = one(
      symbol?.declarations ?? [],
      "Runtime producer requires one immutable constant binding.",
    );
    if (ts.isImportSpecifier(declaration)) {
      const binding = module.importFor(symbol);
      const value = await this.constant(
        await this.resolve(file, binding.specifier),
        binding.name,
        visiting,
      );
      assert(value, "Runtime producer imported constant binding is missing.");
      return value;
    }
    assert(
      ts.isVariableDeclaration(declaration) &&
        ts.isVariableDeclarationList(declaration.parent) &&
        declaration.parent.flags & ts.NodeFlags.Const &&
        declaration.initializer &&
        ts.isNumericLiteral(declaration.initializer),
      "Runtime producer requires an immutable numeric literal constant.",
    );
    const value = Number(declaration.initializer.text);
    assert(
      Number.isSafeInteger(value) && value > 0,
      "Runtime producer protocol must be a positive safe integer.",
    );
    return { key: `${file}:${declaration.getStart(module.tree)}`, value };
  }

  async identity(file, name) {
    const module = await this.module(file);
    const declaration = module.function(name);
    const returned = one(
      declaration.body.statements.filter(ts.isReturnStatement),
      "Runtime identity producer requires one direct identity result.",
    ).expression;
    assert(
      returned &&
        ts.isCallExpression(returned) &&
        ts.isPropertyAccessExpression(returned.expression) &&
        returned.expression.name.text === "freeze" &&
        ts.isIdentifier(returned.expression.expression) &&
        returned.expression.expression.text === "Object" &&
        !module.checker.getSymbolAtLocation(returned.expression.expression) &&
        returned.arguments.length === 1 &&
        ts.isObjectLiteralExpression(returned.arguments[0]),
      "Runtime identity producer requires its original frozen identity object.",
    );
    const object = returned.arguments[0];
    const names = [];
    for (const property of object.properties) {
      assert(
        (ts.isPropertyAssignment(property) ||
          ts.isShorthandPropertyAssignment(property)) &&
          (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)),
        "Runtime identity producer requires explicit identity fields without spreads.",
      );
      names.push(property.name.text);
    }
    assert(
      new Set(names).size === names.length,
      "Runtime identity producer has duplicate identity fields.",
    );
    const property = one(
      object.properties.filter(
        (candidate) => candidate.name.text === "terminalOutputProtocol",
      ),
      "Runtime identity producer does not advertise its protocol binding.",
    );
    const identifier = ts.isShorthandPropertyAssignment(property)
      ? property.name
      : property.initializer;
    assert(
      ts.isIdentifier(identifier),
      "Runtime identity producer must advertise its original protocol binding.",
    );
    const symbol = ts.isShorthandPropertyAssignment(property)
      ? module.checker.getShorthandAssignmentValueSymbol(property)
      : module.checker.getSymbolAtLocation(identifier);
    return this.localConstant(file, module, symbol);
  }

  async web(file, name) {
    const module = await this.module(file);
    const declaration = module.function(name);
    const identity = module.importedCall(declaration.body, "runtimeIdentity");
    const identityBinding = module.capturedResult(identity, declaration.body);
    const result = returned(
      declaration.body,
      "Web producer requires its direct result.",
    );
    if (!module.sameBinding(result, identityBinding)) {
      assert(
        ts.isIdentifier(result),
        "Web producer result must retain its original identity.",
      );
      module.assertImmutableResult(result, declaration.body);
      const publication = one(
        declaration.body.statements.filter(
          (statement) =>
            ts.isExpressionStatement(statement) &&
            ts.isCallExpression(statement.expression) &&
            ts.isPropertyAccessExpression(statement.expression.expression) &&
            ts.isIdentifier(statement.expression.expression.expression) &&
            statement.expression.expression.expression.text === "Object" &&
            !module.checker.getSymbolAtLocation(
              statement.expression.expression.expression,
            ) &&
            statement.expression.expression.name.text === "defineProperty" &&
            statement.expression.arguments.length === 3 &&
            module.sameBinding(statement.expression.arguments[0], result) &&
            ts.isStringLiteral(statement.expression.arguments[1]) &&
            statement.expression.arguments[1].text === "releaseIdentity",
        ),
        "Web producer requires the actual returned app's identity publication.",
      ).expression.arguments[2];
      assert(
        ts.isObjectLiteralExpression(publication) &&
          publication.properties.length === 1 &&
          ts.isPropertyAssignment(publication.properties[0]) &&
          ts.isIdentifier(publication.properties[0].name) &&
          publication.properties[0].name.text === "value" &&
          module.sameBinding(
            publication.properties[0].initializer,
            identityBinding,
          ),
        "Web producer must publish its original identity binding.",
      );
    }
    assert(
      identity.arguments.length > 0 &&
        ts.isStringLiteral(identity.arguments[0]) &&
        identity.arguments[0].text === "web",
      "Web producer requires its actual web identity call.",
    );
    const target = await this.importedTarget(file, module, identity.expression);
    const produced = await this.identity(target.file, target.name);
    const reader = module.function("readLifecycleIdentity", false);
    const readerSymbol = module.checker.getSymbolAtLocation(reader.name);
    assert(
      module.reachesCall(declaration.body, readerSymbol, result),
      "Web producer must call its actual lifecycle identity guard.",
    );
    const guards = [];
    const observed = returned(
      reader.body,
      "Web producer requires its guarded lifecycle identity result.",
    );
    for (const conditional of reader.body.statements.filter(ts.isIfStatement)) {
      const rejecting =
        ts.isThrowStatement(conditional.thenStatement) ||
        (ts.isBlock(conditional.thenStatement) &&
          conditional.thenStatement.statements.length === 1 &&
          ts.isThrowStatement(conditional.thenStatement.statements[0]));
      if (!rejecting) continue;
      for (const comparison of nodes(conditional.expression).filter(
        ts.isBinaryExpression,
      )) {
        if (
          comparison.operatorToken.kind !==
            ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          !ts.isPropertyAccessExpression(comparison.left) ||
          comparison.left.name.text !== "terminalOutputProtocol" ||
          !module.sameBinding(comparison.left.expression, observed) ||
          !ts.isIdentifier(comparison.right)
        )
          continue;
        let parent = comparison;
        while (
          parent !== conditional.expression &&
          (ts.isParenthesizedExpression(parent.parent) ||
            (ts.isBinaryExpression(parent.parent) &&
              parent.parent.operatorToken.kind === ts.SyntaxKind.BarBarToken))
        )
          parent = parent.parent;
        if (parent !== conditional.expression) continue;
        guards.push(
          await this.localConstant(
            file,
            module,
            module.checker.getSymbolAtLocation(comparison.right),
          ),
        );
      }
    }
    const required = one(
      guards,
      "Web producer requires one actual rejecting protocol guard binding.",
    );
    assert(
      produced.key === required.key,
      "Web identity and lifecycle guard must use the same original protocol binding.",
    );
    return required.value;
  }

  async lifecycle(file, name) {
    const module = await this.module(file);
    const declaration = one(
      module.tree.statements.filter(
        (statement) =>
          ts.isClassDeclaration(statement) &&
          statement.name?.text === name &&
          exported(statement),
      ),
      "Lifecycle producer requires its actual exported runtime class.",
    );
    const constructor = one(
      declaration.members.filter(ts.isConstructorDeclaration),
      "Lifecycle producer requires one original constructor.",
    );
    const identity = module.importedCall(constructor.body, "runtimeIdentity");
    assert(
      ts.isStringLiteral(identity.arguments[0]) &&
        identity.arguments[0].text === "lifecycle",
      "Lifecycle producer requires its actual lifecycle identity call.",
    );
    const assignment = identity.parent;
    assert(
      ts.isBinaryExpression(assignment) &&
        assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        assignment.right === identity &&
        ts.isPropertyAccessExpression(assignment.left) &&
        assignment.left.expression.kind === ts.SyntaxKind.ThisKeyword,
      "Lifecycle producer requires original identity ownership.",
    );
    const field = assignment.left.name.text;
    assert(
      nodes(declaration).filter(
        (node) =>
          ts.isBinaryExpression(node) &&
          ts.isPropertyAccessExpression(node.left) &&
          node.left.expression.kind === ts.SyntaxKind.ThisKeyword &&
          node.left.name.text === field &&
          node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment,
      ).length === 1,
      "Lifecycle producer requires one original identity field assignment.",
    );
    const method = one(
      declaration.members.filter(
        (member) =>
          ts.isMethodDeclaration(member) &&
          ts.isIdentifier(member.name) &&
          member.name.text === "identity" &&
          member.body,
      ),
      "Lifecycle producer requires its actual identity method.",
    );
    const returned = one(
      method.body.statements.filter(ts.isReturnStatement),
      "Lifecycle producer requires one advertised identity result.",
    ).expression;
    assert(
      returned &&
        ts.isObjectLiteralExpression(returned) &&
        returned.properties.filter(
          (property) =>
            ts.isSpreadAssignment(property) &&
            ts.isPropertyAccessExpression(property.expression) &&
            property.expression.expression.kind === ts.SyntaxKind.ThisKeyword &&
            property.expression.name.text === field,
        ).length === 1 &&
        returned.properties.every((property) =>
          ts.isSpreadAssignment(property)
            ? ts.isPropertyAccessExpression(property.expression) &&
              property.expression.expression.kind ===
                ts.SyntaxKind.ThisKeyword &&
              property.expression.name.text === field
            : (ts.isPropertyAssignment(property) ||
                ts.isShorthandPropertyAssignment(property)) &&
              ts.isIdentifier(property.name) &&
              property.name.text === "admission",
        ),
      "Lifecycle producer must advertise its original identity field.",
    );
    const target = await this.importedTarget(file, module, identity.expression);
    return (await this.identity(target.file, target.name)).value;
  }

  async derive(role, entrypoint) {
    const module = await this.module(entrypoint);
    const start = module.function("startReleaseRole");
    const invocation = module.importedCall(
      start.body,
      role === "web" ? "buildWebGeneration" : "LifecycleRuntime",
      role === "lifecycle",
    );
    module.advertisedIdentity(start.body, invocation, role);
    const target = await this.importedTarget(
      entrypoint,
      module,
      invocation.expression,
    );
    const terminalOutputProtocol =
      role === "web"
        ? await this.web(target.file, target.name)
        : await this.lifecycle(target.file, target.name);
    for (const [relative, original] of this.#records) {
      const current = await snapshot(path.join(this.#directory, relative));
      assert(
        current.digest === original.digest &&
          current.identity === original.identity,
        "Runtime producer implementation changed before metadata completion.",
      );
    }
    const metadata = {
      schema: 1,
      role,
      entrypoint,
      terminalOutputProtocol,
      implementation: [...this.#records]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([relative, record]) => ({
          path: relative,
          digest: record.digest,
        })),
    };
    assert(
      Buffer.byteLength(canonicalJson(metadata) + "\n") <= 64 * 1024,
      "Runtime compatibility metadata exceeds its 64 KiB bound.",
    );
    return metadata;
  }
}

export class RuntimeCompatibilityProducer {
  #directory;

  constructor({ directory }) {
    this.#directory = directory;
  }

  async #input(input) {
    assert(
      input &&
        Object.keys(input).sort().join() === "entrypoint,role" &&
        ["web", "lifecycle"].includes(input.role) &&
        relativePath(input.entrypoint),
      "Runtime producer requires only its explicit role and emitted entrypoint.",
    );
    assert(
      path.isAbsolute(this.#directory) &&
        path.normalize(this.#directory) === this.#directory &&
        (await fs.realpath(this.#directory)) === this.#directory &&
        (await fs.lstat(this.#directory)).isDirectory(),
      "Runtime producer requires its canonical component directory.",
    );
    return path.join(this.#directory, runtimeCompatibilityPath(input.role));
  }

  async generate(input) {
    input = structuredClone(input);
    const metadata = await this.#input(input);
    let present = true;
    try {
      await fs.lstat(metadata);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      present = false;
    }
    assert(
      !present,
      "Runtime compatibility metadata is a reserved producer output and already exists.",
    );
    return new ImplementationCapture(this.#directory).derive(
      input.role,
      input.entrypoint,
    );
  }

  async verify(input) {
    input = structuredClone(input);
    const metadata = await snapshot(await this.#input(input), 64 * 1024);
    const actual = await new ImplementationCapture(this.#directory).derive(
      input.role,
      input.entrypoint,
    );
    assert(
      metadata.source === canonicalJson(actual) + "\n",
      "Runtime compatibility metadata does not match its actual emitted implementation.",
    );
    return actual;
  }
}
