import { CELL_WORKSPACE_PREFIX } from "../config/paths.ts";

/**
 * Model output can quote the operator's request, working directory and local
 * time zone included, and fixtures are committed. Before a fixture is
 * written, in every string value a home directory becomes `~/`, a home
 * path to the recorder's checkout `<checkout>`, a cell's working directory
 * `<cell workspace>`, a standalone mention of its project `<project>`, a client's home under the runtime
 * directory `<client home>` and the recorder's time zone `<timezone>`;
 * unit/fixture-hygiene.test.ts holds every committed fixture
 * to that and lists the shapes handled.
 *
 * The scrub reads string values, not the serialized JSON, so a path after a
 * newline or tab is seen after that character. A string value can itself
 * hold JSON (tool arguments), where a newline is still the escape `\n`, so
 * a path after a literal `\n`, `\r` or `\t` is taken too, without
 * parsing and re-serializing that JSON. It leaves a path that follows a URL
 * host or another path segment (`https://host/home/…`, `/var/home/…`), and
 * takes one after `file://`.
 */
const HOME_DIRECTORY =
  /(?:(?<=file:\/\/)|(?<=\\[nrt])|(?<![\w.:/-]))\/(?:Users|home)\/[^/"\\\s]+\//gu;

/**
 * Broader than the scrub, for checking committed fixture files as they are
 * stored: any `/Users/<name>/` or `/home/<name>/` not right after a URL host.
 * It over-reports on purpose; a match is for a person to rule on.
 */
const HOME_DIRECTORY_ANYWHERE =
  /(?<![a-z][a-z0-9+.-]*:\/\/[^/\s"\\]+)\/(?:Users|home)\/[A-Za-z0-9._-]+\//giu;

/**
 * A record run's own machine paths: a cell's working directory and the
 * harness's runtime directory, where each client's home sits. Model output
 * can quote them (a code-mode tool call may name its working directory), and
 * neither belongs in a committed fixture. The scrub takes a cell's working
 * directory and a client's home; any other runtime path is left for a
 * person to rule on. unit/fixture-hygiene.test.ts holds committed fixtures
 * to both.
 */
const RUN_LOCAL_PATH = new RegExp(
  `${CELL_WORKSPACE_PREFIX}|/\\.local/runtime/`,
  "gu",
);

/**
 * A cell's temporary working directory, up to and including its own name.
 * Model output can quote it (a compaction summary names the working
 * directory), and it differs on every run and machine.
 */
const CELL_WORKSPACE_PATH = new RegExp(
  `(?:/[^/\\s"'\`<>]+)*/${CELL_WORKSPACE_PREFIX}(?:[A-Za-z0-9]+|\\.{3})`,
  "gu",
);

/**
 * A home path, as the home-directory scrub leaves it, that names a git
 * worktree or the endpoint suite's own directory: the recorder's checkout.
 * Model output can describe where the record run sits (a compaction summary
 * guesses the surrounding project), and that path names the recorder's own
 * layout. The whole path becomes `<checkout>`; any other home path stays.
 */
const CHECKOUT_PATH =
  /(?:(?<=\\[nrt])|(?<![\w.:/-]))~\/(?=[^\s"'`<>()\\]*(?:\/worktrees\/|\/typescript\/integration\/endpoint))[^\s"'`<>()\\]+/gu;

/**
 * The project a cell workspace is named for, on its own: the workspace's name
 * starts with it, and a compaction summary can repeat it outside any path.
 * It is read from the workspace prefix rather than spelled here. A mention
 * that continues the name (`<name>.` or `<name>-`, as the fixture schema and
 * the workspace prefix do) is left alone.
 */
const CELL_PROJECT_NAME = CELL_WORKSPACE_PREFIX.slice(
  0,
  CELL_WORKSPACE_PREFIX.indexOf("-endpoint-cell-"),
);
/**
 * A checkout path that starts with the project's name rather than a home
 * directory (`<name>/<lane>/typescript/integration/endpoint`), as a summary
 * can write it: the whole path becomes `<checkout>`, before the bare name is
 * taken.
 */
const PROJECT_CHECKOUT_PATH = new RegExp(
  `(?:(?<=\\\\[nrt])|(?<![\\w./-]))${escapeRegExp(CELL_PROJECT_NAME)}(?=/)(?=[^\\s"'\`<>()\\\\]*(?:/worktrees/|/typescript/integration/endpoint))[^\\s"'\`<>()\\\\]+`,
  "gu",
);

/**
 * Broader than the scrub, for checking committed fixtures: a home path more
 * than one segment below `~/`. It over-reports on purpose (the scrub keeps
 * `~/work/repo`); a match is for a person to rule on.
 */
const DEEP_HOME_PATH =
  /(?:(?<=\\[nrt])|(?<![\w.:/-]))~\/[^\s"'`<>()\\/]+\/[^\s"'`<>()\\]+/u;

const CELL_PROJECT_MENTION = new RegExp(
  `(?<![\\w./-])${escapeRegExp(CELL_PROJECT_NAME)}(?![\\w.-])`,
  "gu",
);

/**
 * A client's home for one run, up to and including its own name, and the
 * session id Copilot names under it. A model can echo the client's
 * instructions, and Copilot's name its session folder there.
 */
const CLIENT_HOME_PATH =
  /(?:\/[^/\s"'`<>]+)*\/\.local\/runtime\/run-[A-Za-z0-9]+\/[a-z]+(?:-[a-z]+)*-[A-Za-z0-9]{6}(?![A-Za-z0-9])/gu;
const COPILOT_SESSION =
  /(?<=<client home>\/copilot\/session-state\/)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu;

/**
 * An IANA zone name as committed text carries it. Model output can repeat
 * the client's environment context, which names the recorder's local zone;
 * a person running the suite elsewhere should see the same fixtures.
 */
const IANA_ZONE =
  /\b(?:Africa|America|Antarctica|Asia|Atlantic|Australia|Europe|Indian|Pacific)\/[A-Za-z_]+(?:\/[A-Za-z_]+)?\b/gu;

function scrubHomeDirectories(text: string) {
  return text.replace(HOME_DIRECTORY, "~/");
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * The recorder's own zone, as its IANA name and as its city, becomes
 * `<timezone>`. UTC and the Etc/ zones name no place and are left alone.
 */
function scrubTimeZone(text: string, zone: string) {
  if (zone === "UTC" || zone.startsWith("Etc/") || !zone.includes("/")) {
    return text;
  }
  const city = zone.split("/").at(-1)!.replaceAll("_", " ");
  return text
    .replace(new RegExp(`\\b${escapeRegExp(zone)}\\b`, "gu"), "<timezone>")
    .replace(new RegExp(`\\b${escapeRegExp(city)}\\b`, "gu"), "<timezone>");
}

function scrubString(text: string, zone: string) {
  return scrubTimeZone(
    scrubHomeDirectories(text)
      .replace(CHECKOUT_PATH, "<checkout>")
      .replace(CELL_WORKSPACE_PATH, "<cell workspace>")
      .replace(PROJECT_CHECKOUT_PATH, "<checkout>")
      .replace(CELL_PROJECT_MENTION, "<project>")
      .replace(CLIENT_HOME_PATH, "<client home>")
      .replace(COPILOT_SESSION, "<session>"),
    zone,
  );
}

/**
 * The value with every string in it scrubbed; keys and structure kept.
 * `zone` is the recorder's local zone.
 */
function scrubFixtureStrings<T>(
  value: T,
  zone = Intl.DateTimeFormat().resolvedOptions().timeZone,
): T {
  if (typeof value === "string") return scrubString(value, zone) as T;
  if (Array.isArray(value)) {
    return value.map((entry) => scrubFixtureStrings(entry, zone)) as T;
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        scrubFixtureStrings(entry, zone),
      ]),
    ) as T;
  }
  return value;
}

/**
 * Whether one stored string value names the recorder's layout: a home path
 * below `~/`, the recorder's checkout or the cell workspace's project.
 * unit/fixture-hygiene.test.ts holds every committed fixture to it.
 */
function namesRecorderLayout(text: string) {
  return [
    DEEP_HOME_PATH,
    CHECKOUT_PATH,
    PROJECT_CHECKOUT_PATH,
    CELL_PROJECT_MENTION,
  ].some((pattern) => new RegExp(pattern.source, "u").test(text));
}

export {
  HOME_DIRECTORY,
  HOME_DIRECTORY_ANYWHERE,
  IANA_ZONE,
  namesRecorderLayout,
  RUN_LOCAL_PATH,
  scrubFixtureStrings,
  scrubHomeDirectories,
  scrubTimeZone,
};
