import { UserButton } from "@clerk/nextjs";
import { auth, currentUser } from "@clerk/nextjs/server";
import Link from "next/link";
import "./family/family.css";
import "./shell.css";

const workspaceLinks = [
  {
    href: "/app/calls",
    index: "01",
    title: "Foreground calls",
    copy: "Register this browser, choose a child profile and invite another adult.",
  },
  {
    href: "/app/library",
    index: "02",
    title: "Story library",
    copy: "Review saved chapters and private replays.",
  },
  {
    href: "/app/pipeline",
    index: "03",
    title: "Pipeline status",
    copy: "Check story, replay, review, and quota readiness.",
  },
  {
    href: "/app/metrics",
    index: "04",
    title: "Chapter activity",
    copy: "Review measured processing activity for your family’s chapters.",
  },
  {
    href: "/app/preferences",
    index: "05",
    title: "Preferences",
    copy: "Manage family limits, controls, and beta settings.",
  },
  {
    href: "/demo",
    index: "06",
    title: "Illustrated demo",
    copy: "Explore the sample story adventure without a live call.",
  },
];

export default async function AppDashboard() {
  const { userId } = await auth();
  const user = userId ? await currentUser() : null;
  const firstName = user?.firstName;

  return (
    <main className="dashboardPage">
      <header className="dashboardHeader">
        <Link className="dashboardBrand" href="/" aria-label="StoryTime home">
          <span aria-hidden="true">ST</span>
          StoryTime
        </Link>
        <div className="dashboardAccount">
          <span>Adult workspace</span>
          {userId ? <UserButton /> : null}
        </div>
      </header>

      <div className="dashboardShell">
        <section className="dashboardIntro" aria-labelledby="dashboard-title">
          <p className="dashboardEyebrow">Family story space</p>
          <h1 id="dashboard-title">
            {firstName ? `Good to see you, ${firstName}.` : "Ready for another chapter?"}
          </h1>
          <p>
            Start a protected story call, check a saved chapter, or review the controls around your
            family space.
          </p>
        </section>

        <Link className="dashboard-family-setup" href="/app/family" prefetch={false}>
          Set up your family <span aria-hidden="true">→</span>
        </Link>

        <section className="dashboardGrid" aria-label="StoryTime workspace">
          <Link className="startCall" href="/app/calls" prefetch={false}>
            <div className="callStatus">
              <span aria-hidden="true" />
              Foreground calls
            </div>
            <div className="startCallCopy">
              <p>New adventure call</p>
              <h2>Bring someone far away into tonight&apos;s story.</h2>
            </div>
            <span className="startCallAction">
              Open call inbox <i aria-hidden="true">→</i>
            </span>
            <div className="callIllustration" aria-hidden="true">
              <i />
              <i />
              <span>Adult connection first</span>
            </div>
          </Link>

          <aside className="readinessPanel" aria-labelledby="readiness-title">
            <div>
              <p className="dashboardEyebrow">Today</p>
              <h2 id="readiness-title">Workspace readiness</h2>
            </div>
            <dl>
              <div>
                <dt>Environment</dt>
                <dd>
                  <span className="statusOk" />
                  Synthetic demo
                </dd>
              </div>
              <div>
                <dt>Child data</dt>
                <dd>None required</dd>
              </div>
              <div>
                <dt>Recording</dt>
                <dd>Off until consent</dd>
              </div>
            </dl>
            <Link href="/child-privacy">
              Review the safety boundary <span aria-hidden="true">↗</span>
            </Link>
          </aside>
        </section>

        <section className="workspaceLinks" aria-labelledby="workspace-title">
          <header>
            <p className="dashboardEyebrow">Workspace</p>
            <h2 id="workspace-title">Everything around the chapter</h2>
          </header>
          <div>
            {workspaceLinks.map((item) => (
              <Link href={item.href} key={item.href}>
                <span>{item.index}</span>
                <strong>{item.title}</strong>
                <p>{item.copy}</p>
                <i aria-hidden="true">→</i>
              </Link>
            ))}
          </div>
        </section>
      </div>
    </main>
  );
}
