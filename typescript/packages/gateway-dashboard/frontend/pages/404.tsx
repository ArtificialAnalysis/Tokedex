import Link from 'next/link';

// The export's not-found page. Next's default one sets its layout with inline
// style attributes and a <style> element, which the gateway's CSP refuses
// with user management on; this one uses the stylesheet only.
export default function NotFound() {
  return (
    <div className="not-found">
      <h1>Page not found</h1>
      <p>This dashboard has no page at that address.</p>
      <Link className="btn btn-secondary" href="/">
        Back to the overview
      </Link>
    </div>
  );
}
