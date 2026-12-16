import Link from "next/link";
import type { ReactNode } from "react";
import "./family-notice.css";

const notices = [
  { href: "/child-privacy", title: "Child privacy" },
  { href: "/privacy", title: "Privacy" },
  { href: "/terms", title: "Terms" },
] as const;

type Notice = (typeof notices)[number]["title"];

export function FamilyNotice({
  title,
  intro,
  children,
}: {
  title: Notice;
  intro: string;
  children: ReactNode;
}) {
  return (
    <main className="family-notice" aria-labelledby="family-notice-title">
      <div className="family-notice-frame">
        <header className="family-notice-header">
          <Link className="family-notice-brand" href="/">
            StoryTime
          </Link>
          <nav aria-label="Family notices">
            {notices.map(({ href, title: label }) => (
              <Link href={href} key={href} aria-current={label === title ? "page" : undefined}>
                {label}
              </Link>
            ))}
          </nav>
        </header>
        <article className="family-notice-article">
          <header className="family-notice-intro">
            <h1 id="family-notice-title">{title}</h1>
            <p>{intro}</p>
            <p className="family-notice-reference">
              Preview notice reference <time dateTime="2026-07-10">2026-07-10</time>
            </p>
          </header>
          <div className="family-notice-copy">{children}</div>
        </article>
      </div>
    </main>
  );
}
