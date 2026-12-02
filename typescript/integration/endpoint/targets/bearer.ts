import { randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The developer bearer format the local Worker stack mints. The Node gateways
 * mint the same shape so the credential validation in run/credentials.ts
 * and every client driver sees one token grammar regardless of target.
 */
const DEVELOPER_BEARER = /^aar_dev_np\.devh_[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/u;

/**
 * The compiled Node gateway's virtual key (`tokedex_vk_<ULID>_<secret>`). The
 * gateway-compiled target hands its callers one, because public tool
 * custody engages only for a virtual key.
 */
const VIRTUAL_KEY_BEARER =
  /^tokedex_vk_[0-9A-HJKMNP-TV-Z]{26}_[A-Za-z0-9_-]{43}$/u;

/** Every bearer a local router target may hand its callers. */
const ROUTER_BEARERS = Object.freeze([DEVELOPER_BEARER, VIRTUAL_KEY_BEARER]);

function mintDeveloperBearer() {
  const handle = randomBytes(16).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  return `aar_dev_np.devh_${handle}.${secret}`;
}

/** Constant-time equality for a presented bearer against the minted one. */
function bearerMatches(presented: unknown, expected: string) {
  if (typeof presented !== "string") return false;
  const left = Buffer.from(presented, "utf8");
  const right = Buffer.from(expected, "utf8");
  if (left.length !== right.length) {
    timingSafeEqual(right, right);
    return false;
  }
  return timingSafeEqual(left, right);
}

/** The bearer carried by an Authorization header, or undefined. */
function bearerFromAuthorization(header: unknown) {
  if (typeof header !== "string") return undefined;
  const match = /^Bearer\s+(.+)$/iu.exec(header.trim());
  return match?.[1] || undefined;
}

export {
  DEVELOPER_BEARER,
  ROUTER_BEARERS,
  VIRTUAL_KEY_BEARER,
  bearerFromAuthorization,
  bearerMatches,
  mintDeveloperBearer,
};
