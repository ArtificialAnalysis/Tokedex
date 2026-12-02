import { Fragment } from "react";
import Link from "next/link";
import { getBreadcrumb, type SectionId } from "@/lib/nav";
import { SectionVariants } from "./section-variants";

export function Breadcrumb({ href }: { href: string }) {
  return <SectionVariants href={href} render={(section) => <Trail href={href} section={section} />} />;
}

function Trail({ href, section }: { href: string; section: SectionId }) {
  const crumbs = getBreadcrumb(href, section);
  if (crumbs.length === 0) return null;
  return (
    <nav className="breadcrumb" aria-label="Breadcrumb">
      {crumbs.map((c, i) => (
        <Fragment key={`${i}-${c.href}`}>
          {i > 0 ? (
            <span className="breadcrumb-sep" aria-hidden>
              /
            </span>
          ) : null}
          {i === crumbs.length - 1 ? (
            <span aria-current="page">{c.title}</span>
          ) : (
            <Link href={c.href}>{c.title}</Link>
          )}
        </Fragment>
      ))}
    </nav>
  );
}
