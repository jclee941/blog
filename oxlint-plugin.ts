type Location = {
  readonly start: { readonly line: number; readonly column: number };
  readonly end: { readonly line: number; readonly column: number };
};
type Context = {
  readonly report: (issue: { readonly loc: Location; readonly message: string }) => void;
  readonly sourceCode: {
    readonly getAllComments: () => readonly { readonly value: string; readonly loc: Location }[];
  };
};
type Name = { readonly type: string; readonly name?: string; readonly value?: unknown };

const nameOf = (node: Name) =>
  node.type === "Identifier" ? node.name : node.type === "Literal" ? String(node.value) : undefined;

// Host access a test makes only through tests/ci/sh.ts, whose children get a hermetic env:
// the developer's variables, git hooks and .env must never decide a result.
const HOST_MEMBERS = new Map<string, readonly string[]>([
  ["process", ["env"]],
  ["Bun", ["env", "spawn", "spawnSync", "$"]],
  ["import.meta", ["env"]],
]);
const HOST_IMPORTS = new Map<string, readonly string[] | "all">([
  ["bun", ["env", "spawn", "spawnSync", "$"]],
  ["process", ["env"]],
  ["node:process", ["env"]],
  ["child_process", "all"],
  ["node:child_process", "all"],
]);
const HOST_MESSAGE = "Start processes and read the environment only through tests/ci/sh.ts.";

// Local configuration plugin: no runtime application dependency.
export default {
  meta: { name: "blog" },
  rules: {
    "no-em-dash-copy": {
      create(context: Context) {
        return {
          Literal(node: { readonly value: unknown; readonly loc: Location }) {
            if (typeof node.value === "string" && node.value.includes("\u2014")) {
              context.report({ loc: node.loc, message: "Use plain punctuation in product copy." });
            }
          },
          TemplateElement(node: {
            readonly value: { readonly cooked: string | null };
            readonly loc: Location;
          }) {
            if (node.value.cooked?.includes("\u2014")) {
              context.report({ loc: node.loc, message: "Use plain punctuation in product copy." });
            }
          },
          JSXText(node: { readonly value: string; readonly loc: Location }) {
            if (node.value.includes("\u2014")) {
              context.report({ loc: node.loc, message: "Use plain punctuation in product copy." });
            }
          },
        };
      },
    },
    "require-suppression-reason": {
      create(context: Context) {
        return {
          Program() {
            for (const comment of context.sourceCode.getAllComments()) {
              if (
                /(?:oxlint|eslint)-disable|@ts-(?:ignore|expect-error|nocheck)/.test(
                  comment.value,
                ) &&
                !/--\s*\S.{5,}/.test(comment.value)
              ) {
                context.report({
                  loc: comment.loc,
                  message: "A suppression requires an explicit -- reason.",
                });
              }
            }
          },
        };
      },
    },
    "hermetic-test-process": {
      create(context: Context) {
        return {
          MemberExpression(node: {
            readonly object: Name;
            readonly property: Name;
            readonly computed: boolean;
            readonly loc: Location;
          }) {
            const owner = node.object.type === "MetaProperty" ? "import.meta" : nameOf(node.object);
            const key = node.computed
              ? node.property.type === "Literal"
                ? String(node.property.value)
                : undefined
              : node.property.name;
            if (owner && key && HOST_MEMBERS.get(owner)?.includes(key)) {
              context.report({ loc: node.loc, message: HOST_MESSAGE });
            }
          },
          ImportDeclaration(node: {
            readonly source: { readonly value: unknown };
            readonly specifiers: readonly { readonly imported?: Name }[];
            readonly loc: Location;
          }) {
            const banned = HOST_IMPORTS.get(String(node.source.value));
            const names = node.specifiers.map((s) => (s.imported ? nameOf(s.imported) : undefined));
            if (banned === "all" || names.some((n) => n !== undefined && banned?.includes(n))) {
              context.report({ loc: node.loc, message: HOST_MESSAGE });
            }
          },
        };
      },
    },
  },
};
