/**
 * Directories kept in `content/` that the site does not publish: the
 * contributor guide. The site, its link checker, the raw Markdown twins and the
 * CLI's bundled guide all skip them.
 */
const UNPUBLISHED_DIRECTORIES = ["guides/"];

export function isPublishedMarkdown(relativePath) {
  const file = relativePath.replaceAll("\\", "/");
  return !UNPUBLISHED_DIRECTORIES.some((directory) => file.startsWith(directory));
}
