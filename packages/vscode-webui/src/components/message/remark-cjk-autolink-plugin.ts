import type { Link, Parent, Root, Text } from "mdast";
import { SKIP, visit } from "unist-util-visit";

// Full-width / CJK punctuation characters that cannot be part of a bare URL
// autolink literal and should terminate it when adjacent without whitespace.
const CjkAutolinkBoundaryRegex =
  /[\u2014\u2018\u2019\u201C\u201D\u2026\u3000-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]/;

function isBareAutolink(node: Link): node is Link & { children: [Text] } {
  if (node.children.length !== 1) return false;
  const child = node.children[0];
  if (child.type !== "text") return false;
  return (
    child.value === node.url ||
    node.url === `http://${child.value}` ||
    node.url === `https://${child.value}`
  );
}

/**
 * Split trailing full-width/CJK punctuation (and everything after it) out of
 * GFM bare autolink literals so adjacent CJK text like
 * `https://github.com/org/repo/pull/1（说明）` doesn't get swallowed into the URL.
 */
export function remarkCjkAutolinkPlugin() {
  return (tree: Root) => {
    visit(
      tree,
      "link",
      (node: Link, index: number | undefined, parent: Parent | undefined) => {
        if (index === undefined || !parent || !isBareAutolink(node)) {
          return;
        }

        const textNode = node.children[0];
        const match = CjkAutolinkBoundaryRegex.exec(textNode.value);
        if (!match || match.index === 0) {
          return;
        }

        const linkText = textNode.value.slice(0, match.index);
        const trailingText = textNode.value.slice(match.index);

        textNode.value = linkText;
        node.url = node.url.slice(0, node.url.length - trailingText.length);

        parent.children.splice(index + 1, 0, {
          type: "text",
          value: trailingText,
        });

        return [SKIP, index + 2];
      },
    );
    return tree;
  };
}
