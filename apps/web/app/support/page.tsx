import type { Metadata } from "next";
import Link from "next/link";
import React from "react";
import { FamilyControlsLink } from "../privacy/FamilyControlsLink";
import "../family-notice.css";
import "./support.css";

export const metadata: Metadata = {
  title: "Support and service status | StoryTime",
  description: "Find help with StoryTime safety, privacy, technical issues, and service status.",
  referrer: "no-referrer",
};

export const dynamic = "force-dynamic";

function publicDestination(value: string | undefined) {
  // Reject even empty query, fragment, and credential delimiters before URL normalization.
  if (!value || !/^https:\/\/[^/@?#\\\s\p{Cc}]+(?:\/[^?#\\\s\p{Cc}]*)?$/iu.test(value)) {
    return null;
  }

  const url = URL.parse(value);
  return url?.protocol === "https:" && url.hostname && !url.username && !url.password
    ? url.href
    : null;
}

export default function SupportPage() {
  const supportUrl = publicDestination(process.env.STORYTIME_SUPPORT_URL);
  const statusUrl = publicDestination(process.env.STORYTIME_STATUS_URL);

  return (
    <main className="family-notice support-page" aria-labelledby="support-title">
      <div className="family-notice-frame">
        <header className="family-notice-header">
          <Link className="family-notice-brand" href="/" prefetch={false}>
            StoryTime
          </Link>
          <nav aria-label="StoryTime information">
            <Link href="/trust" prefetch={false}>
              Trust and safety
            </Link>
            <FamilyControlsLink source="support-header">Family privacy controls</FamilyControlsLink>
          </nav>
        </header>

        <article className="family-notice-article">
          <header className="family-notice-intro">
            <h1 id="support-title">Support and service status</h1>
            <p>Choose what you need help with.</p>
            <nav className="support-topics" aria-label="Help topics">
              <ul>
                <li>
                  <a href="#safety">Safety incident</a>
                </li>
                <li>
                  <a href="#privacy">Privacy help</a>
                </li>
                <li>
                  <a href="#technical">Technical help</a>
                </li>
                <li>
                  <a href="#service-status">Service status</a>
                </li>
              </ul>
            </nav>
          </header>

          <div className="family-notice-copy">
            <section aria-labelledby="safety">
              <h2 id="safety" tabIndex={-1}>
                Safety incident
              </h2>
              <p>
                End the call if it is still active and stay with your child. If anyone is in
                immediate danger, contact local emergency services.
              </p>
              <p>
                For a StoryTime safety concern, <a href="#contact-support">contact support</a> when
                available.
              </p>
            </section>

            <section aria-labelledby="privacy">
              <h2 id="privacy" tabIndex={-1}>
                Privacy help
              </h2>
              <p>
                Read about withdrawing consent, requesting access to your data, and requesting
                deletion in{" "}
                <FamilyControlsLink source="support-topic">
                  Family privacy controls
                </FamilyControlsLink>
                .
              </p>
            </section>

            <section aria-labelledby="technical">
              <h2 id="technical" tabIndex={-1}>
                Technical help
              </h2>
              <p>
                <a href="#service-status">Check service status</a> first. For a camera or microphone
                issue, check permissions for StoryTime in your browser or device settings.
              </p>
            </section>

            <section className="family-notice-help" aria-labelledby="contact-support">
              <h2 id="contact-support" tabIndex={-1}>
                Contact support
              </h2>
              {supportUrl ? (
                <>
                  <p>
                    Opening the support site starts contact. Send your message there when you are
                    ready.
                  </p>
                  <p>
                    Describe the issue without sharing child names, family media, story content,
                    passwords, or invitation links.
                  </p>
                  <p>
                    <a href={supportUrl} rel="noreferrer">
                      Open support site
                    </a>
                  </p>
                </>
              ) : (
                <p>
                  Online support contact is currently unavailable. Use the steps for your issue
                  above and check back later for the contact link.
                </p>
              )}
            </section>

            <section aria-labelledby="service-status">
              <h2 id="service-status" tabIndex={-1}>
                Service status
              </h2>
              {statusUrl ? (
                <p>
                  <a href={statusUrl} rel="noreferrer">
                    Open the service status page
                  </a>
                </p>
              ) : (
                <p>
                  The service status page is currently unavailable. Check back later for updates.
                  For a recurring problem, follow the technical help steps above.
                </p>
              )}
            </section>
          </div>
        </article>
      </div>
    </main>
  );
}
