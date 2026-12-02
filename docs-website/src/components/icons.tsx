import Link from "next/link";
import { SITE_NAME } from "@/lib/nav";

export function GitHubIcon({ size = 18, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden
      className={className}
    >
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

/** The Artificial Analysis mark, shared with the favicon and the gateway dashboard. */
export function Logo({ className }: { className?: string }) {
  return (
    <Link href="/" className={`logo ${className ?? ""}`} aria-label={`${SITE_NAME} home`}>
      <svg
        className="logo-mark"
        width="18"
        height="18"
        viewBox="0 0 16 16"
        fill="currentColor"
        aria-hidden
        xmlns="http://www.w3.org/2000/svg"
      >
        <path d="M13.9823 16.0001H15.9784V12.0027H13.9823H11.9863V16.0001H13.9823Z" />
        <path d="M7.98404 0L3.99202 3.99742H0V7.99484H5.98803L9.98005 3.99742H11.9865V0H7.98404Z" />
        <path d="M7.98404 7.99475L3.99202 12.0026H0V16H5.98803L9.98005 12.0026H11.9865V7.99475H7.98404Z" />
        <path d="M15.9784 7.99473V3.99731H13.9823H11.9863V7.99473H13.9823H15.9784Z" />
      </svg>
      <span className="logo-word">{SITE_NAME}</span>
    </Link>
  );
}
