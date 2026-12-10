import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { ArtifactModule } from "./artifact-module.mjs";

afterEach(() => vi.restoreAllMocks());

function moduleSource(source, file = "fixture.mjs") {
  return new ArtifactModule({ file, source });
}

function literalEdge(source, kind, literal, specifier) {
  const start = source.indexOf(literal);
  return { kind, specifier, start, end: start + literal.length };
}

describe("ArtifactModule module edges", () => {
  it("records imports and re-exports as complete literal spans in source order", () => {
    const source = [
      'import "./side-effect.mjs";',
      "import value, { item as renamed } from './value.mjs';",
      'import * as namespace from "./namespace.mjs";',
      'export { value as exported } from "./exported.mjs";',
      'export * from "./star.mjs";',
      'export * as grouped from "./grouped.mjs";',
      "export { value };",
    ].join("\n");
    const artifact = moduleSource(source);
    expect(artifact.imports).toEqual(
      [
        ['"./side-effect.mjs"', "./side-effect.mjs"],
        ["'./value.mjs'", "./value.mjs"],
        ['"./namespace.mjs"', "./namespace.mjs"],
        ['"./exported.mjs"', "./exported.mjs"],
        ['"./star.mjs"', "./star.mjs"],
        ['"./grouped.mjs"', "./grouped.mjs"],
      ].map(([literal, specifier]) =>
        literalEdge(source, "import-statement", literal, specifier),
      ),
    );
    expect(artifact.unresolvedImports).toEqual([]);
  });

  it("records literal dynamic imports and preserves import attributes as data", () => {
    const source = [
      'import data from "./static.json" with { type: "json" };',
      'await import("./dynamic.json", { with: { type: "json" } });',
      'import(`./template.json`, { with: { type: "json" } });',
    ].join("\n");
    const artifact = moduleSource(source);
    expect(artifact.imports).toEqual([
      literalEdge(
        source,
        "import-statement",
        '"./static.json"',
        "./static.json",
      ),
      literalEdge(
        source,
        "dynamic-import",
        '"./dynamic.json"',
        "./dynamic.json",
      ),
      literalEdge(
        source,
        "dynamic-import",
        "`./template.json`",
        "./template.json",
      ),
    ]);
    const edge = artifact.imports[0];
    expect(
      artifact.rewrite(new Map([[edge.start, "./replacement.json"]])),
    ).toBe(
      source.slice(0, edge.start) +
        '"./replacement.json"' +
        source.slice(edge.end),
    );
  });

  it("records require and require.resolve as potential lexical calls only", () => {
    const source = [
      'const dependency = require("./dependency.cjs");',
      'require.resolve(`./resolved.cjs`, { paths: ["./lookup"] });',
      'function shadowed(require) { return require("./shadowed.cjs"); }',
      'function shadowedResolve(require) { return require.resolve("./shadowed-resolve.cjs"); }',
    ].join("\n");
    expect(moduleSource(source).imports).toEqual([
      literalEdge(
        source,
        "require-call",
        '"./dependency.cjs"',
        "./dependency.cjs",
      ),
      literalEdge(
        source,
        "require-resolve",
        "`./resolved.cjs`",
        "./resolved.cjs",
      ),
      literalEdge(source, "require-call", '"./shadowed.cjs"', "./shadowed.cjs"),
      literalEdge(
        source,
        "require-resolve",
        '"./shadowed-resolve.cjs"',
        "./shadowed-resolve.cjs",
      ),
    ]);
  });

  it("records parenthesized, optional and literal resolve property calls without resolving bindings", () => {
    const source = [
      '(require)("./parenthesized.cjs");',
      '(require.resolve)("./method.cjs");',
      '(require).resolve("./receiver.cjs");',
      'require?.("./optional.cjs");',
      'require?.resolve?.("./optional-resolve.cjs");',
      'require["resolve"]("./element.cjs");',
    ].join("\n");
    expect(moduleSource(source).imports).toEqual([
      literalEdge(
        source,
        "require-call",
        '"./parenthesized.cjs"',
        "./parenthesized.cjs",
      ),
      literalEdge(source, "require-resolve", '"./method.cjs"', "./method.cjs"),
      literalEdge(
        source,
        "require-resolve",
        '"./receiver.cjs"',
        "./receiver.cjs",
      ),
      literalEdge(source, "require-call", '"./optional.cjs"', "./optional.cjs"),
      literalEdge(
        source,
        "require-resolve",
        '"./optional-resolve.cjs"',
        "./optional-resolve.cjs",
      ),
      literalEdge(
        source,
        "require-resolve",
        '"./element.cjs"',
        "./element.cjs",
      ),
    ]);
  });

  it("uses decoded specifiers but keeps the entire escaped literal span", () => {
    const source = String.raw`import "./\u006dodule.mjs";`;
    const artifact = moduleSource(source);
    expect(artifact.imports).toEqual([
      literalEdge(
        source,
        "import-statement",
        String.raw`"./\u006dodule.mjs"`,
        "./module.mjs",
      ),
    ]);
  });

  it("keeps repeated specifiers distinct by their literal positions", () => {
    const source = 'import "same"; import("same"); require("same");';
    const artifact = moduleSource(source);
    expect(artifact.imports.map((edge) => edge.start)).toEqual([7, 22, 39]);
    expect(new Set(artifact.imports.map((edge) => edge.start)).size).toBe(3);
    expect(
      artifact.rewrite(new Map([[artifact.imports[1].start, "changed"]])),
    ).toBe('import "same"; import("changed"); require("same");');
  });

  it("ignores ordinary strings, comments, regular expressions, property calls and import.meta", () => {
    const source = [
      '// import "./comment.mjs"; require("./comment.cjs");',
      '/* export * from "./block.mjs"; import("./block-dynamic.mjs"); */',
      "const text = \"require('./text.cjs')\";",
      'const template = `import("./template.mjs")`;',
      'const pattern = /import\\("not-a-module"\\)/;',
      'const object = { require(value) { return value; }, resolve: "data" };',
      'object.require("./member.cjs"); object.resolve("./unrelated.cjs");',
      'require.cache["./cache.cjs"]; require[method]("./unknown.cjs");',
      'import.meta.resolve("./meta.mjs"); import.meta.url;',
      'String.raw`require("./tag.cjs")`;',
    ].join("\n");
    const artifact = moduleSource(source);
    expect(artifact.imports).toEqual([]);
    expect(artifact.unresolvedImports).toEqual([]);
    expect(artifact.rewrite(new Map())).toBe(source);
  });

  it("handles declaration imports without emitting or attempting resolution", () => {
    const source = [
      'import type { Row } from "./row.mjs";',
      'export type { Shape } from "./shape.mjs";',
      'import legacy = require("./legacy.cjs");',
      'export type Lookup = import("./type-only.mjs").Lookup;',
    ].join("\n");
    const artifact = moduleSource(source, "fixture.d.ts");
    expect(
      artifact.imports.map(({ kind, specifier }) => ({ kind, specifier })),
    ).toEqual([
      { kind: "import-statement", specifier: "./row.mjs" },
      { kind: "import-statement", specifier: "./shape.mjs" },
      { kind: "require-call", specifier: "./legacy.cjs" },
    ]);
    expect(artifact.unresolvedImports).toEqual([]);
  });

  it("uses the filename to parse JSX without treating attributes as imports", () => {
    const source =
      'import View from "./view.mjs"; export const page = <View title="require(ignored)" />;';
    expect(moduleSource(source, "fixture.tsx").imports).toEqual([
      literalEdge(source, "import-statement", '"./view.mjs"', "./view.mjs"),
    ]);
  });

  it("does not execute application statements or load imported files", () => {
    const read = vi.spyOn(ts.sys, "readFile").mockImplementation(() => {
      throw new Error("Unexpected compiler file read.");
    });
    const exists = vi.spyOn(ts.sys, "fileExists").mockImplementation(() => {
      throw new Error("Unexpected compiler file lookup.");
    });
    const source =
      'throw new Error("Application executed"); import "./does-not-exist.mjs";';
    expect(moduleSource(source).imports[0].specifier).toBe(
      "./does-not-exist.mjs",
    );
    expect(read).not.toHaveBeenCalled();
    expect(exists).not.toHaveBeenCalled();
  });

  it("records literal spans after argument comments without changing that trivia", () => {
    const source =
      'import(/* dynamic */ "./child.mjs"); require.resolve(/* resolve */ `./child.cjs`);';
    const artifact = moduleSource(source);
    expect(artifact.imports).toEqual([
      literalEdge(source, "dynamic-import", '"./child.mjs"', "./child.mjs"),
      literalEdge(source, "require-resolve", "`./child.cjs`", "./child.cjs"),
    ]);
    expect(
      artifact.rewrite(
        new Map(
          artifact.imports.map((edge) => [edge.start, "./replacement.mjs"]),
        ),
      ),
    ).toBe(
      'import(/* dynamic */ "./replacement.mjs"); require.resolve(/* resolve */ "./replacement.mjs");',
    );
  });
});

describe("ArtifactModule unresolved inputs", () => {
  it.each([
    ["dynamic-import", "import(name)", "name"],
    ["dynamic-import", "import(`./${name}.mjs`)", "`./${name}.mjs`"],
    ["dynamic-import", 'import("./" + name)', '"./" + name'],
    ["require-call", "require(name)", "name"],
    ["require-resolve", "require.resolve(prefix + name)", "prefix + name"],
    ["require-call", 'require(("./wrapped.cjs"))', '("./wrapped.cjs")'],
    ["require-call", "require(...paths)", "...paths"],
    ["require-call", "require()", "require()"],
    ["require-resolve", "require.resolve()", "require.resolve()"],
  ])(
    "reports %s expression %s instead of guessing a module",
    (kind, call, expression) => {
      const source = `const prefix = "🧩"; ${call};`;
      const artifact = moduleSource(source);
      const start = source.indexOf(expression);
      expect(artifact.imports).toEqual([]);
      expect(artifact.unresolvedImports).toEqual([
        { kind, expression, start, end: start + expression.length },
      ]);
      expect(artifact.rewrite(new Map())).toBe(source);
      expect(() => artifact.rewrite(new Map([[start, "guessed"]]))).toThrow(
        /position|span/i,
      );
    },
  );

  it("reports nested literal edges and unresolved outer expressions independently", () => {
    const source =
      'require(import("./nested.mjs")); import(getPath(require("./inner.cjs")));';
    const artifact = moduleSource(source);
    expect(
      artifact.imports.map(({ kind, specifier }) => ({ kind, specifier })),
    ).toEqual([
      { kind: "dynamic-import", specifier: "./nested.mjs" },
      { kind: "require-call", specifier: "./inner.cjs" },
    ]);
    expect(
      artifact.unresolvedImports.map(({ kind, expression }) => ({
        kind,
        expression,
      })),
    ).toEqual([
      { kind: "require-call", expression: 'import("./nested.mjs")' },
      { kind: "dynamic-import", expression: 'getPath(require("./inner.cjs"))' },
    ]);
  });
});

describe("ArtifactModule import.meta.url resources", () => {
  it("records the compiled Claude helper import and the terminal supervisor Python resource", () => {
    const source = [
      'const files = await import(new URL("../../../helpers/claude-conversation-policy.mjs", import.meta.url).href);',
      'const source = readFileSync(new URL("../../helpers/terminal-supervisor.py", import.meta.url), "utf8");',
    ].join("\n");
    const artifact = moduleSource(source);
    expect(artifact.resources).toEqual([
      {
        ...literalEdge(
          source,
          "import-meta-url",
          '"../../../helpers/claude-conversation-policy.mjs"',
          "../../../helpers/claude-conversation-policy.mjs",
        ),
        loadsModule: true,
      },
      {
        ...literalEdge(
          source,
          "import-meta-url",
          '"../../helpers/terminal-supervisor.py"',
          "../../helpers/terminal-supervisor.py",
        ),
        loadsModule: false,
      },
    ]);
    expect(artifact.imports).toEqual([]);
    expect(artifact.unresolvedImports).toEqual([]);
    expect(artifact.unresolvedResources).toEqual([]);
  });

  it.each([
    'import(new URL("./module.mjs", import.meta.url));',
    'import(new URL("./module.mjs", import.meta.url).href);',
    'import((new URL("./module.mjs", import.meta.url)));',
    'import((new URL("./module.mjs", import.meta.url).href));',
    'import((new URL("./module.mjs", import.meta.url)).href, { with: { type: "json" } });',
    'import(new (URL)("./module.mjs", (import.meta.url)).href);',
  ])("recognizes the exact URL or href import argument: %s", (source) => {
    const artifact = moduleSource(source);
    expect(artifact.resources).toEqual([
      {
        ...literalEdge(
          source,
          "import-meta-url",
          '"./module.mjs"',
          "./module.mjs",
        ),
        loadsModule: true,
      },
    ]);
    expect(artifact.imports).toEqual([]);
    expect(artifact.unresolvedImports).toEqual([]);
  });

  it.each([
    'consume(new URL("./data.bin", import.meta.url));',
    'import(new URL("./data.bin", import.meta.url).pathname);',
    'import(new URL("./data.bin", import.meta.url).toString());',
    'import(String(new URL("./data.bin", import.meta.url)));',
    'import(new URL("./data.bin", import.meta.url)["href"]);',
    'import(new URL("./data.bin", import.meta.url)?.href);',
    'import(condition ? new URL("./data.bin", import.meta.url) : other);',
    'const url = new URL("./data.bin", import.meta.url); import(url);',
    'require(new URL("./data.bin", import.meta.url).href);',
  ])(
    "does not infer a module load from indirect resource usage: %s",
    (source) => {
      const artifact = moduleSource(source);
      expect(artifact.resources).toEqual([
        {
          ...literalEdge(
            source,
            "import-meta-url",
            '"./data.bin"',
            "./data.bin",
          ),
          loadsModule: false,
        },
      ]);
      expect(artifact.unresolvedImports).toHaveLength(
        source.startsWith("consume") ? 0 : 1,
      );
    },
  );

  it("keeps shadowed URL constructors as syntactic references without executing them", () => {
    const source =
      'function local(URL) { throw new Error("do not run"); return import(new URL("./module.mjs", import.meta.url).href); }';
    const artifact = moduleSource(source);
    expect(artifact.resources[0]).toMatchObject({
      specifier: "./module.mjs",
      loadsModule: true,
    });
    expect(artifact.unresolvedImports).toEqual([]);
  });

  it("ignores ordinary URL strings and constructors without the exact import.meta.url base", () => {
    const source = [
      "const text = \"new URL('./data.py', import.meta.url)\";",
      '// new URL("./comment.py", import.meta.url)',
      'const plain = new URL("https://example.test/data");',
      'const absolute = new URL("https://example.test/data", "https://base.test/");',
      'const relative = new URL("./relative.py", base);',
      'const filename = new URL("./filename.py", import.meta.filename);',
      'const computedBase = new URL("./computed-base.py", import.meta["url"]);',
      'const optionalBase = new URL("./optional-base.py", import.meta?.url);',
      'const member = new namespace.URL("./member.py", import.meta.url);',
      'const callable = URL("./callable.py", import.meta.url);',
      'const extra = new URL("./extra.py", import.meta.url, other);',
    ].join("\n");
    const artifact = moduleSource(source);
    expect(artifact.resources).toEqual([]);
    expect(artifact.unresolvedResources).toEqual([]);
    expect(artifact.rewrite(new Map())).toBe(source);
  });

  it("reports absolute URL specifiers without deciding whether to pack them", () => {
    const source =
      'const data = new URL("https://example.test/data", import.meta.url);';
    expect(moduleSource(source).resources).toEqual([
      {
        ...literalEdge(
          source,
          "import-meta-url",
          '"https://example.test/data"',
          "https://example.test/data",
        ),
        loadsModule: false,
      },
    ]);
  });

  it.each([
    "name",
    '"./" + name',
    "`./${name}.py`",
    '("./wrapped.py")',
    "...paths",
    'import("./nested.mjs")',
  ])(
    "reports computed resource arguments instead of evaluating %s",
    (expression) => {
      const source = `const unicode = "🧩"; new URL(${expression}, import.meta.url);`;
      const artifact = moduleSource(source);
      const start = source.indexOf(expression);
      expect(artifact.resources).toEqual([]);
      expect(artifact.unresolvedResources).toEqual([
        { expression, start, end: start + expression.length },
      ]);
      expect(() =>
        artifact.rewrite(new Map([[start, "./guessed.py"]])),
      ).toThrow(/position|span/i);
    },
  );

  it("retains an unresolved import when the URL specifier is computed", () => {
    const source = "import(new URL(computed, import.meta.url).href);";
    const artifact = moduleSource(source);
    const start = source.indexOf("computed");
    expect(artifact.resources).toEqual([]);
    expect(artifact.unresolvedResources).toEqual([
      { expression: "computed", start, end: start + "computed".length },
    ]);
    expect(artifact.unresolvedImports).toHaveLength(1);
    expect(artifact.unresolvedImports[0].expression).toBe(
      "new URL(computed, import.meta.url).href",
    );
  });

  it("distinguishes a nested module URL from an unresolved containing resource", () => {
    const source =
      'new URL(import(new URL("./module.mjs", import.meta.url).href), import.meta.url);';
    const artifact = moduleSource(source);
    expect(artifact.resources).toEqual([
      {
        ...literalEdge(
          source,
          "import-meta-url",
          '"./module.mjs"',
          "./module.mjs",
        ),
        loadsModule: true,
      },
    ]);
    expect(
      artifact.unresolvedResources.map(({ expression }) => expression),
    ).toEqual(['import(new URL("./module.mjs", import.meta.url).href)']);
    expect(artifact.unresolvedImports).toEqual([]);
  });

  it("rewrites import and resource literals together without changing ordinary strings or trivia", () => {
    const source = [
      '\uFEFFconst data = "./same.py"; // 🧩 new URL("./same.py", import.meta.url)',
      'import "./ordinary.mjs";',
      "const helper = new URL(/* preserve */ `./same.py`, import.meta.url);",
      'const module = import(new URL("./same.mjs", import.meta.url).href);',
      "",
    ].join("\r\n");
    const artifact = moduleSource(source);
    const replacements = new Map([
      [artifact.resources[1].start, "../modules/replaced.mjs"],
      [artifact.imports[0].start, "../modules/ordinary.mjs"],
      [artifact.resources[0].start, "../resources/supervisor.py"],
    ]);
    const expected = [
      '\uFEFFconst data = "./same.py"; // 🧩 new URL("./same.py", import.meta.url)',
      'import "../modules/ordinary.mjs";',
      'const helper = new URL(/* preserve */ "../resources/supervisor.py", import.meta.url);',
      'const module = import(new URL("../modules/replaced.mjs", import.meta.url).href);',
      "",
    ].join("\r\n");
    expect(Buffer.from(artifact.rewrite(replacements))).toEqual(
      Buffer.from(expected),
    );
    expect(artifact.rewrite(new Map())).toBe(source);
  });

  it("freezes both resource arrays and their records", () => {
    const artifact = moduleSource(
      'new URL("./literal.py", import.meta.url); new URL(computed, import.meta.url);',
    );
    for (const records of [artifact.resources, artifact.unresolvedResources]) {
      expect(Object.isFrozen(records)).toBe(true);
      expect(Object.isFrozen(records[0])).toBe(true);
      expect(() => records.push({})).toThrow(TypeError);
      expect(() => {
        records[0].start = 0;
      }).toThrow(TypeError);
    }
    expect(() => {
      artifact.resources = [];
    }).toThrow(TypeError);
    expect(() => {
      artifact.unresolvedResources = [];
    }).toThrow(TypeError);
  });

  it("applies the existing specifier bounds and quoting rules to resources", () => {
    const source = String.raw`new URL('./\u0064ata.py', import.meta.url);`;
    const artifact = moduleSource(source);
    const edge = artifact.resources[0];
    expect(edge.specifier).toBe("./data.py");
    expect(artifact.rewrite(new Map([[edge.start, "./data.py"]]))).toBe(source);
    const replacement = './quoted"\\🧩.py';
    const rewritten = artifact.rewrite(new Map([[edge.start, replacement]]));
    expect(moduleSource(rewritten).resources[0].specifier).toBe(replacement);
    expect(() =>
      artifact.rewrite(new Map([[edge.start + 1, "./bad.py"]])),
    ).toThrow(/position|span/i);
    expect(() => artifact.rewrite(new Map([[edge.start, "bad\0.py"]]))).toThrow(
      /specifier/i,
    );
    expect(() =>
      moduleSource(`new URL("${"x".repeat(4097)}", import.meta.url);`),
    ).toThrow(/specifier/i);
  });

  it("counts resources and imports against one reference bound without double-counting a URL import", () => {
    const source =
      'import "x";'.repeat(65535) +
      'import(new URL("./module.mjs", import.meta.url).href);';
    const artifact = moduleSource(source);
    expect(artifact.imports).toHaveLength(65535);
    expect(artifact.resources).toHaveLength(1);
    expect(artifact.unresolvedImports).toEqual([]);
    expect(() =>
      moduleSource(source + 'new URL("./extra.py", import.meta.url);'),
    ).toThrow(/reference.*limit|65536/i);
    expect(() =>
      moduleSource(source + "new URL(computed, import.meta.url);"),
    ).toThrow(/reference.*limit|65536/i);
  });
});

describe("ArtifactModule rewrite", () => {
  it("changes only requested literal spans while preserving shebang, comments, CRLF, Unicode and data", () => {
    const source = [
      "#!/usr/bin/env node",
      '// import "./module.mjs"; 🧩',
      'const data = "./module.mjs"; const unicode = "Žluťoučký 🧩";',
      'import /* keep */ value from /* keep too */ "./module.mjs";',
      "const dynamic = import(`./child.mjs`);",
      "const untouched = require('./leave.cjs');",
      "",
    ].join("\r\n");
    const artifact = moduleSource(source);
    const [staticEdge, dynamicEdge] = artifact.imports;
    const replacements = new Map([
      [dynamicEdge.start, "../changed/child.mjs"],
      [staticEdge.start, "../changed/main.mjs"],
    ]);
    const expected =
      source.slice(0, staticEdge.start) +
      '"../changed/main.mjs"' +
      source.slice(staticEdge.end, dynamicEdge.start) +
      '"../changed/child.mjs"' +
      source.slice(dynamicEdge.end);
    expect(Buffer.from(artifact.rewrite(replacements))).toEqual(
      Buffer.from(expected),
    );
    expect(artifact.imports[0]).toEqual(staticEdge);
    expect(artifact.rewrite(new Map())).toBe(source);
  });

  it("preserves a BOM and UTF-16 positions rather than confusing them with UTF-8 byte offsets", () => {
    const source = '\uFEFFconst text = "🧩";\r\nimport "./child.mjs";\r\n';
    const artifact = moduleSource(source);
    const edge = artifact.imports[0];
    expect(source.slice(edge.start, edge.end)).toBe('"./child.mjs"');
    expect(Buffer.byteLength(source.slice(0, edge.start))).toBeGreaterThan(
      edge.start,
    );
    expect(artifact.rewrite(new Map([[edge.start, "./changed.mjs"]]))).toBe(
      '\uFEFFconst text = "🧩";\r\nimport "./changed.mjs";\r\n',
    );
  });

  it("quotes replacement values as data instead of introducing executable syntax", () => {
    const source = 'import "./child.mjs";';
    const artifact = moduleSource(source);
    const replacement =
      './quote"; globalThis.changed = true; //\\🧩` ${value}.mjs';
    const rewritten = artifact.rewrite(
      new Map([[artifact.imports[0].start, replacement]]),
    );
    expect(rewritten).toBe(`import ${JSON.stringify(replacement)};`);
    expect(
      moduleSource(rewritten).imports.map((edge) => edge.specifier),
    ).toEqual([replacement]);
  });

  it("preserves original escapes and quote style when the decoded value is unchanged", () => {
    const source = String.raw`import './\u006dodule.mjs';`;
    const artifact = moduleSource(source);
    expect(
      artifact.rewrite(new Map([[artifact.imports[0].start, "./module.mjs"]])),
    ).toBe(source);
  });

  it("rewrites against the original snapshot independently of previous calls and option mutation", () => {
    const options = { file: "fixture.mjs", source: 'import "./original.mjs";' };
    const artifact = new ArtifactModule(options);
    const edge = artifact.imports[0];
    options.source = 'import "./tampered.mjs";';
    expect(artifact.rewrite(new Map([[edge.start, "./first.mjs"]]))).toBe(
      'import "./first.mjs";',
    );
    expect(artifact.rewrite(new Map([[edge.start, "./second.mjs"]]))).toBe(
      'import "./second.mjs";',
    );
    expect(artifact.rewrite(new Map())).toBe('import "./original.mjs";');
  });

  it("exposes frozen arrays and records that cannot forge rewrite spans", () => {
    const artifact = moduleSource('import "./child.mjs"; require(computed);');
    expect(Object.isFrozen(artifact.imports)).toBe(true);
    expect(Object.isFrozen(artifact.imports[0])).toBe(true);
    expect(Object.isFrozen(artifact.unresolvedImports)).toBe(true);
    expect(Object.isFrozen(artifact.unresolvedImports[0])).toBe(true);
    expect(() => artifact.imports.push({ start: 0, end: 6 })).toThrow(
      TypeError,
    );
    expect(() => {
      artifact.imports[0].start = 0;
    }).toThrow(TypeError);
    expect(() => {
      artifact.unresolvedImports[0].expression = "forged";
    }).toThrow(TypeError);
    expect(() => {
      artifact.imports = [];
    }).toThrow(TypeError);
  });

  it.each([undefined, null, [], {}, [[7, "changed"]], new Set([7])])(
    "rejects non-Map replacements %j",
    (replacements) => {
      expect(() =>
        moduleSource('import "./child.mjs";').rewrite(replacements),
      ).toThrow(/Map/);
    },
  );

  it.each([
    0,
    6,
    8,
    20,
    -1,
    7.5,
    NaN,
    Infinity,
    "7",
    null,
    {},
    Number.MAX_SAFE_INTEGER,
  ])("rejects forged or non-integer literal positions %j", (position) => {
    expect(() =>
      moduleSource('import "./child.mjs";').rewrite(
        new Map([[position, "changed"]]),
      ),
    ).toThrow(/position|span/i);
  });

  it.each([
    undefined,
    null,
    42,
    {},
    "",
    "\0",
    "bad\npath",
    "bad\rpath",
    "bad\tpath",
    "\u007f",
    "\ud800",
    "x".repeat(4097),
  ])("rejects invalid replacement specifiers %#", (specifier) => {
    const artifact = moduleSource('import "./child.mjs";');
    expect(() =>
      artifact.rewrite(new Map([[artifact.imports[0].start, specifier]])),
    ).toThrow(/specifier/i);
  });

  it("accepts exactly 4096 UTF-16 code units for a replacement specifier", () => {
    const artifact = moduleSource('import "./child.mjs";');
    const specifier = "x".repeat(4096);
    expect(
      artifact.rewrite(new Map([[artifact.imports[0].start, specifier]])),
    ).toBe(`import "${specifier}";`);
  });
});

describe("ArtifactModule syntax and resource bounds", () => {
  it.each([
    'import "unterminated;',
    'import { value from "./child.mjs";',
    'export * from "./child.mjs" with { type: };',
    'import("./child.mjs";',
    'require("./child.cjs";',
    "const = ;",
    'function missing() { import "./child.mjs";',
    "/* unterminated",
    String.raw`import "./\uZZZZ.mjs";`,
    'const value: string = "TypeScript is not JavaScript";',
  ])(
    "rejects malformed source with file and compiler location: %s",
    (source) => {
      expect(() => moduleSource(source, "broken.mjs")).toThrow(
        /broken\.mjs:\d+:\d+.*TS\d+/,
      );
    },
  );

  it.each([undefined, null, 42, {}, Buffer.from("source")])(
    "rejects non-string source %#",
    (source) => {
      expect(() => moduleSource(source)).toThrow(/source/i);
    },
  );

  it.each([undefined, null, 42, {}, "", "bad\0file.mjs"])(
    "rejects invalid filenames %#",
    (file) => {
      expect(() => new ArtifactModule({ file, source: "" })).toThrow(/file/i);
    },
  );

  it("accepts empty source without manufacturing edges", () => {
    const artifact = moduleSource("");
    expect(artifact.imports).toEqual([]);
    expect(artifact.unresolvedImports).toEqual([]);
    expect(artifact.rewrite(new Map())).toBe("");
  });

  it("accepts exactly 4 MiB of source and rejects one extra byte", () => {
    const source = "//" + "x".repeat(4 * 1024 * 1024 - 2);
    expect(moduleSource(source).rewrite(new Map())).toBe(source);
    expect(() => moduleSource(source + "x")).toThrow(/source.*limit|4 MiB/i);
  });

  it("bounds source by UTF-8 bytes rather than UTF-16 length", () => {
    expect(() => moduleSource("//" + "🧩".repeat(1024 * 1024))).toThrow(
      /source.*limit|4 MiB/i,
    );
  });

  it("accepts exactly 65536 references and rejects the next parsed edge", () => {
    const source = 'import "x";'.repeat(65536);
    const artifact = moduleSource(source);
    expect(artifact.imports).toHaveLength(65536);
    expect(() => moduleSource(source + 'import "x";')).toThrow(
      /reference.*limit|65536/i,
    );
  });

  it("counts computed and literal references against the same bound", () => {
    const source = 'import "x";'.repeat(65535) + "require(computed);";
    const artifact = moduleSource(source);
    expect(artifact.imports.length + artifact.unresolvedImports.length).toBe(
      65536,
    );
    expect(() => moduleSource(source + "require.resolve(computed);")).toThrow(
      /reference.*limit|65536/i,
    );
  });

  it("bounds original decoded specifiers as well as replacement values", () => {
    expect(
      moduleSource(`import "${"x".repeat(4096)}";`).imports[0].specifier,
    ).toHaveLength(4096);
    expect(() => moduleSource(`import "${"x".repeat(4097)}";`)).toThrow(
      /specifier/i,
    );
    expect(() =>
      moduleSource(`import "${String.raw`\u0078`.repeat(4097)}";`),
    ).toThrow(/specifier/i);
  });
});
