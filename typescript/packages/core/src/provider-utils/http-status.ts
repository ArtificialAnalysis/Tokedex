/** A non-success response retained by a transport with redirects disabled. */
export function isRetainedRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}
