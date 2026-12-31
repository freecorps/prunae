import { describe, expect, it } from "vitest";
import {
  detectLanguage,
  extractCalledIdentifiers,
  extractImportSpecifiers,
  extractSymbols,
  findEnclosingSymbols,
  findIdentifierLines,
  findRelatedTestPaths,
  isTestPath,
  maskSource,
  resolveImports,
  sliceLines,
  testSubject,
} from "../src/index.ts";
import type { DiffLine, SourceSymbol } from "../src/index.ts";

function brief(symbols: SourceSymbol[]): string[] {
  return symbols.map((s) => `${s.startLine}-${s.endLine} ${s.kind} ${s.name}${s.parent ? ` <${s.parent}>` : ""}`);
}

const TS = `import { x } from "./x";
// function fake() { never a symbol }
const re = /[{}]/g; const s = "{ not a brace";
export interface Opts {
  a: number;
  cb(): void;
}
export type Pair<T> =
  | { kind: "a"; v: T }
  | { kind: "b" };
@Component({ sel: "x" })
export class Service extends Base {
  private cache = new Map<string, number>();
  @Input() name: string;
  constructor(private readonly dep: Dep) {
    super();
  }
  async load(id: string): Promise<{ ok: boolean }> {
    const t = \`\${id} } {\`;
    function inner() { return 1; }
    return { ok: true };
  }
  handle = async (e: Event) => {
    this.load("x");
  };
  get size(): number { return 1; }
  abstract run(): void;
}
export const helper = (a: number) =>
  a * 2;
export default function () {
  return 0;
}
const notFn = (1 + 2) * 3;
`;

const PY = `import os

@decorator
def top(a,
        b):
    """doc
not dedented: still inside the docstring
    """
    return a

class Foo(Base):
    x = 1

    def m(self):
        if x:
            pass
# a comment at column 0
        return 2
    async def n(self): return 3

def after(): pass
`;

const GO = `package main

type Server struct {
	addr string
}

type Handler func(w int)

func (s *Server) Start(ctx context.Context) error {
	raw := \`raw {\`
	return nil
}

func main() {
	fmt.Println("}")
}
`;

const RS = `#[derive(Debug)]
pub struct Point { x: i32, y: i32 }

pub trait Shape {
    fn area(&self) -> f64;
}

impl<T: Clone> fmt::Display for Wrapper<T> where T: Debug {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let c = '{';
        write!(f, "{}", r#"}"#)
    }
}

pub(crate) async fn run<'a>(x: &'a str) -> Result<(), E> {
    Ok(())
}
`;

const JAVA = `package x;

@Service
public class UserService implements Svc {
    private final Repo repo = new Repo();

    @Autowired
    public UserService(Repo repo) {
        this.repo = repo;
    }

    @Override
    public <T> List<Map<String, T>> find(String q) throws IOException {
        return repo.find(q);
    }
}
`;

describe("detectLanguage", () => {
  it("maps extensions and falls back to unknown", () => {
    expect(["a.ts", "a.mts", "a.tsx", "b.js", "b.cjs", "c.jsx", "d.py", "e.go", "f.rs", "G.java", "README.md", "Makefile"].map(detectLanguage)).toEqual(
      ["ts", "ts", "tsx", "js", "js", "jsx", "py", "go", "rs", "java", "unknown", "unknown"],
    );
  });
});

describe("maskSource", () => {
  it("blanks comments and literals while keeping length and newlines", () => {
    const src = 'const a = "x{";\n// }\nconst r = /}/g; const t = `a${b}c`;\n';
    const masked = maskSource(src, "ts");
    expect(masked.length).toBe(src.length);
    expect(masked.split("\n").length).toBe(src.split("\n").length);
    expect(masked).not.toContain("{");
    expect(masked).not.toContain("}");
    expect(masked).toContain("b");
  });

  it("handles Rust lifetimes, chars and raw strings, Python triple quotes, Go raw strings", () => {
    expect(maskSource("fn f<'a>(x: &'a str) { let c = '}'; let r = r#\"}\"#; }", "rs")).toMatch(/^fn f<'a>\(x: &'a str\) \{ let c = +; let r = +; \}$/);
    expect(maskSource('x = """\n}\n"""\ny = 1 # }\n', "py")).not.toContain("}");
    expect(maskSource("s := `\n}\n`", "go")).not.toContain("}");
  });
});

describe("extractSymbols", () => {
  it("TypeScript: classes, members, nested functions, types, arrow consts, default export", () => {
    expect(brief(extractSymbols(TS, "src/service.ts"))).toEqual([
      "4-7 interface Opts",
      "8-10 type Pair",
      "11-28 class Service",
      "15-17 method constructor <Service>",
      "18-22 method load <Service>",
      "20-20 function inner <load>",
      "23-25 method handle <Service>",
      "26-26 method size <Service>",
      "27-27 method run <Service>",
      "29-30 function helper",
      "31-33 function default",
    ]);
    const load = extractSymbols(TS, "src/service.ts").find((s) => s.name === "load");
    expect(load?.signature).toBe("async load(id: string): Promise<{ ok: boolean }>");
    expect(load?.depth).toBe(1);
  });

  it("TypeScript: finds the body after literal types, constraints and type operators", () => {
    const heads = [
      'export function f(x: string): "a" | "b" {',
      "export function f(x: string): 'a//b' {",
      "export function f(x: string): `a${string}` | undefined {",
      'export function f(x: string): /* "why" */ { a: "x" } | "none" {',
      "export function f(x: string): string /* | */ {",
      "export function f<T extends { id: string }>(x: T): T {",
      "export function f<T extends { id: string } = { id: string }>(x: T): T {",
      "export function f<T extends keyof { a: 1 }>(x: T): T {",
      "export function f(x: unknown): x is { id: string } {",
      'export function f<T>(x: T): T extends { a: 1 } ? "a" : { b: 1 } {',
      "export class f<T extends { id: string }> {",
      'export function f(\n  x: string,\n): "a" | "b" {',
    ];
    for (const head of heads) {
      const src = `${head}\n  const y = { a: 1 };\n  return g(y);\n}\n\nexport function next() {\n  return 1;\n}\n`;
      const end = src.slice(0, src.indexOf("\n}\n") + 2).split("\n").length;
      expect(extractSymbols(src, "a.ts").filter((s) => s.depth === 0).map((s) => [s.name, s.startLine, s.endLine]), head).toEqual([["f", 1, end], ["next", end + 2, end + 4]]);
    }
  });

  it("JavaScript/JSX share the TS extractor", () => {
    const src = "export function App() {\n  return <div className='x'>{items.map((i) => <Item key={i} />)}</div>;\n}\nfunction next() {}\n";
    expect(brief(extractSymbols(src, "App.jsx"))).toEqual(["1-3 function App", "4-4 function next"]);
  });

  it("Python: indentation blocks, decorators, docstrings, one-liners, methods", () => {
    expect(brief(extractSymbols(PY, "pkg/mod.py"))).toEqual([
      "3-9 function top",
      "11-19 class Foo",
      "14-18 method m <Foo>",
      "19-19 method n <Foo>",
      "21-21 function after",
    ]);
    expect(extractSymbols(PY, "pkg/mod.py")[0]?.signature).toBe("def top(a, b):");
  });

  it("Go: structs, type declarations, functions and receiver methods", () => {
    expect(brief(extractSymbols(GO, "server.go"))).toEqual([
      "3-5 struct Server",
      "7-7 type Handler",
      "9-12 method Start <Server>",
      "14-16 function main",
    ]);
  });

  it("Rust: attributes, traits, impls (generics stripped) and methods", () => {
    expect(brief(extractSymbols(RS, "src/lib.rs"))).toEqual([
      "1-2 struct Point",
      "4-6 trait Shape",
      "5-5 method area <Shape>",
      "8-13 impl fmt::Display for Wrapper",
      "9-12 method fmt <fmt::Display for Wrapper>",
      "15-17 function run",
    ]);
  });

  it("Java: annotated classes, constructors and generic methods (field initializers ignored)", () => {
    expect(brief(extractSymbols(JAVA, "src/main/java/x/UserService.java"))).toEqual([
      "3-16 class UserService",
      "7-10 method UserService <UserService>",
      "12-15 method find <UserService>",
    ]);
  });

  it("returns [] for unknown languages and survives CRLF", () => {
    expect(extractSymbols("function a() {}", "a.txt")).toEqual([]);
    expect(brief(extractSymbols("function a() {\r\n  return 1;\r\n}\r\n", "a.js"))).toEqual(["1-3 function a"]);
  });
});

describe("findEnclosingSymbols", () => {
  it("returns innermost blocks, deduplicated, collapsing nested picks into their ancestor", () => {
    const blocks = findEnclosingSymbols(TS, "src/service.ts", [19, 21, 24, 2, 30]);
    expect(blocks.map((b) => `${b.name}:${b.startLine}-${b.endLine}:${b.changedLines.join(",")}`)).toEqual([
      "load:18-22:19,21",
      "handle:23-25:24",
      "helper:29-30:30",
    ]);
    expect(blocks[0]?.text).toBe(sliceLines(TS, 18, 22));

    const merged = findEnclosingSymbols(TS, "src/service.ts", [20, 19]);
    expect(merged.map((b) => `${b.name}:${b.changedLines.join(",")}`)).toEqual(["load:19,20"]);
  });

  it("works for Python changed lines", () => {
    expect(findEnclosingSymbols(PY, "pkg/mod.py", [18]).map((b) => `${b.name}:${b.changedLines.join(",")}`)).toEqual(["m:18"]);
    expect(findEnclosingSymbols(PY, "pkg/mod.py", [17, 13]).map((b) => `${b.name}:${b.changedLines.join(",")}`)).toEqual(["Foo:13,17"]);
  });
});

describe("extractCalledIdentifiers", () => {
  it("collects calls and type references from added lines, dropping keywords, built-ins, strings and comments", () => {
    const lines: DiffLine[] = [
      { kind: "add", content: "const user = await loadUser(id); // fetchAll(x)", oldLine: null, newLine: 1 },
      { kind: "add", content: 'if (validateToken(token)) console.log("callMe()");', oldLine: null, newLine: 2 },
      { kind: "del", content: "removedCall();", oldLine: 3, newLine: null },
      { kind: "add", content: "const svc: UserService = new UserService(repo.findAll());", oldLine: null, newLine: 3 },
      { kind: "add", content: "items.map((i) => loadUser(i)); f(x);", oldLine: null, newLine: 4 },
    ];
    expect(extractCalledIdentifiers(lines)).toEqual(["loadUser", "UserService", "validateToken", "findAll"]);
  });

  it("accepts raw strings and a language", () => {
    expect(extractCalledIdentifiers(["result = compute_total(items)  # helper(x)", "print(len(x))"], { language: "py" })).toEqual(["compute_total"]);
  });
});

describe("findIdentifierLines", () => {
  it("finds whole-word code references only", () => {
    const src = 'import { loadUser } from "./a";\nconst s = "loadUser";\n// loadUser\nloadUserX();\nawait loadUser(1);\n';
    expect(findIdentifierLines(src, "b.ts", ["loadUser", "missing"])).toEqual(new Map([["loadUser", [1, 5]]]));
  });
});

describe("imports", () => {
  it("resolves relative JS/TS, Python, Java, Rust and Go imports against the tree", () => {
    const tree = new Set([
      "src/a.ts",
      "src/util/index.ts",
      "src/b.tsx",
      "pkg/__init__.py",
      "pkg/helpers.py",
      "pkg/sub/core.py",
      "src/main/java/com/acme/Repo.java",
      "crate/src/lib.rs",
      "crate/src/net.rs",
      "crate/src/model/mod.rs",
      "internal/store/store.go",
      "internal/store/store_test.go",
    ]);
    const ts = 'import { u } from "./util";\nimport B from "./b.js";\n// import "./nope";\nconst z = require("lodash");\n';
    expect(resolveImports(ts, "src/a.ts", tree)).toEqual(["src/util/index.ts", "src/b.tsx"]);
    expect(extractImportSpecifiers(ts, "src/a.ts")).toEqual(["./util", "./b.js", "lodash"]);
    expect(resolveImports("from .helpers import go\nfrom .sub import core\nimport os\n", "pkg/__init__.py", tree)).toEqual([
      "pkg/helpers.py",
      "pkg/sub/core.py",
    ]);
    expect(resolveImports("import com.acme.Repo;\nimport java.util.List;\n", "src/main/java/com/acme/Svc.java", tree)).toEqual([
      "src/main/java/com/acme/Repo.java",
    ]);
    expect(resolveImports("mod net;\nuse crate::model::User;\n", "crate/src/lib.rs", tree)).toEqual(["crate/src/net.rs", "crate/src/model/mod.rs"]);
    expect(resolveImports('import (\n\t"fmt"\n\t"example.com/app/internal/store"\n)\n', "cmd/main.go", tree)).toEqual(["internal/store/store.go"]);
  });
});

describe("related tests", () => {
  const tree = [
    "src/foo.ts",
    "src/foo.test.ts",
    "src/__tests__/foo.test.ts",
    "test/foo.test.ts",
    "test/unrelated.test.ts",
    "packages/core/src/chunker.ts",
    "packages/core/test/chunker.test.ts",
    "packages/other/test/chunker.test.ts",
    "server/handler.go",
    "server/handler_test.go",
    "app/models/user.py",
    "tests/models/test_user.py",
    "src/main/java/com/acme/Repo.java",
    "src/test/java/com/acme/RepoTest.java",
    "src/index.ts",
    "lib/index.test.ts",
    "src/widget/index.tsx",
    "src/widget/widget.spec.tsx",
    "src/foo.service.ts",
    "src/foo.service.spec.ts",
  ];

  it("identifies test files", () => {
    expect(testSubject("src/foo.test.ts")).toBe("foo");
    expect(testSubject("src/foo.service.spec.ts")).toBe("foo.service");
    expect(testSubject("x/handler_test.go")).toBe("handler");
    expect(testSubject("tests/test_user.py")).toBe("user");
    expect(testSubject("src/test/java/RepoTest.java")).toBe("Repo");
    expect(testSubject("src/__tests__/bar.ts")).toBe("bar");
    expect(testSubject("src/foo.ts")).toBeNull();
    expect(isTestPath("tests/fixtures/data.ts")).toBe(true);
  });

  it("ranks siblings, __tests__ and mirrored trees, and excludes touched paths", () => {
    expect(findRelatedTestPaths("src/foo.ts", tree)).toEqual(["src/foo.test.ts", "src/__tests__/foo.test.ts", "test/foo.test.ts"]);
    expect(findRelatedTestPaths("src/foo.ts", tree, { exclude: ["src/foo.test.ts"], max: 1 })).toEqual(["src/__tests__/foo.test.ts"]);
    expect(findRelatedTestPaths("packages/core/src/chunker.ts", tree)[0]).toBe("packages/core/test/chunker.test.ts");
    expect(findRelatedTestPaths("server/handler.go", tree)).toEqual(["server/handler_test.go"]);
    expect(findRelatedTestPaths("app/models/user.py", tree)).toEqual(["tests/models/test_user.py"]);
    expect(findRelatedTestPaths("src/main/java/com/acme/Repo.java", tree)).toEqual(["src/test/java/com/acme/RepoTest.java"]);
    expect(findRelatedTestPaths("src/widget/index.tsx", tree)).toEqual(["src/widget/widget.spec.tsx"]);
    expect(findRelatedTestPaths("src/foo.service.ts", tree)).toEqual(["src/foo.service.spec.ts"]);
    expect(findRelatedTestPaths("src/foo.test.ts", tree)).toEqual([]);
  });

  it("does not pair generic stems across unrelated directories", () => {
    expect(findRelatedTestPaths("src/index.ts", ["src/index.ts", "deep/elsewhere/index.test.ts"])).toEqual([]);
  });
});
