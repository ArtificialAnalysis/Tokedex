/**
 * The tags a lane may put in front of a provider path it sends to the
 * double, in this order and each optional:
 *
 *   /_deployment/<deployment id>/_upstream/<upstream host>/<upstream path>
 *
 * `_upstream` names the host the request was bound for, so providers whose
 * wires share a path stay apart; `_deployment` names the catalogue member
 * that sent it, so members serving one model stay apart. The double strips
 * both before it matches a wire. A deployment id is percent-encoded, since
 * catalogue ids may contain `/`.
 */
const PATH_TAGS =
  /^(?:\/_deployment\/([A-Za-z0-9._%-]+))?(?:\/_upstream\/([A-Za-z0-9.-]+(?::\d+)?))?(\/.*)?$/u;
const ENCODED_DEPLOYMENT_ID = /^[A-Za-z0-9._%-]+$/u;
const UPSTREAM_HOST = /^[A-Za-z0-9.-]+(?::\d+)?$/u;

interface PathTags {
  deployment: string | undefined;
  upstreamHost: string | undefined;
  pathname: string;
}

function parsePathTags(pathname: string): PathTags {
  const matched = PATH_TAGS.exec(pathname);
  if (matched === null) {
    return { deployment: undefined, upstreamHost: undefined, pathname };
  }
  let deployment: string | undefined;
  try {
    deployment = matched[1] === undefined ? undefined : decodeURIComponent(matched[1]);
  } catch {
    return { deployment: undefined, upstreamHost: undefined, pathname };
  }
  return {
    deployment,
    upstreamHost: matched[2],
    pathname: matched[3] ?? "/",
  };
}

function pathTagPrefix({
  deployment = undefined,
  upstreamHost = undefined,
}: {
  deployment?: string | undefined;
  upstreamHost?: string | undefined;
}): string {
  const encoded = deployment === undefined ? undefined : encodeURIComponent(deployment);
  if (encoded !== undefined && !ENCODED_DEPLOYMENT_ID.test(encoded)) {
    throw new Error(`deployment id ${JSON.stringify(deployment)} cannot be a path tag`);
  }
  if (upstreamHost !== undefined && !UPSTREAM_HOST.test(upstreamHost)) {
    throw new Error(`upstream host ${JSON.stringify(upstreamHost)} cannot be a path tag`);
  }
  return [
    encoded === undefined ? "" : `/_deployment/${encoded}`,
    upstreamHost === undefined ? "" : `/_upstream/${upstreamHost}`,
  ].join("");
}

export { parsePathTags, pathTagPrefix };
export type { PathTags };
