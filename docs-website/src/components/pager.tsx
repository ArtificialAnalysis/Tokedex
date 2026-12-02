import Link from "next/link";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { getPager, type SectionId } from "@/lib/nav";
import { SectionVariants } from "./section-variants";

/** Previous and next page in the current section's sidebar order. */
export function Pager({ href }: { href: string }) {
  return <SectionVariants href={href} render={(section) => <SectionPager href={href} section={section} />} />;
}

function SectionPager({ href, section }: { href: string; section: SectionId }) {
  const { prev, next } = getPager(href, section);
  if (!prev && !next) return null;
  return (
    <nav className="pager" aria-label="Pagination">
      {prev ? (
        <Link href={prev.href} className="pager-card pager-prev">
          <span className="pager-eyebrow">
            <ArrowLeft size={13} aria-hidden /> Previous
          </span>
          <span className="pager-title">{prev.title}</span>
        </Link>
      ) : (
        <span />
      )}
      {next ? (
        <Link href={next.href} className="pager-card pager-next">
          <span className="pager-eyebrow">
            Next <ArrowRight size={13} aria-hidden />
          </span>
          <span className="pager-title">{next.title}</span>
        </Link>
      ) : (
        <span />
      )}
    </nav>
  );
}
