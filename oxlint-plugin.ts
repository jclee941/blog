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
  },
};
